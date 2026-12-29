import { z } from "zod";
import type { AuthorityRepositories } from "../storage/sqlite/authority-repositories.js";
import type { WorkbookOperationReceipt } from "../../models/dashboard/workbooks.js";
import { WorkbookReferenceRowCandidateWireSchema } from "../../models/dashboard/run-detail.js";
import { deriveSchemaHash } from "../../models/validation/schema-bound-value.js";
import type { RunRecord } from "../../models/run/record.js";
import type { CommandRequest } from "../../rules/commands/commands.js";
import { deriveStableUuid } from "../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { localDatePart } from "../../rules/time/clock.js";
import { WorkbookLibraryError } from "../workbooks/workbook-library-error.js";
import { currentWorkbookAtRevision, writeRecordedRunWorkbook } from "../workbooks/workbook-library-service.js";
import { ONBOARDING_ROSTER_GATE_ID, OnboardingRosterChoiceSchema } from "../../models/workflows/onboarding/roster.js";
import { onboardingRosterRow } from "../../rules/onboarding/roster.js";
import { rejectCommandRequest } from "./commands/command-refusal.js";
import { batchReferenceRows, isBatchReferenceWorkflow, type BatchCandidate, type BatchRows } from "./workbook-references.js";
import { onboardingReference } from "./workbook-events.js";
import { batchReferenceSelections, completeBatchChoice } from "./workbook-audit.js";
import { referenceOfOperation, appendReceipt, capturedOperations, resolvingEntry, liveRosterSources, liveOperationCandidates, expectedSourceChange } from "./workbook-operations.js";
import type { RunWorkbookServiceDeps } from "./workbook-reads.js";

type ReferenceCommand = Extract<CommandRequest, { type: "resolve-workbook-reference-row" }>;
type RowCommand = Extract<CommandRequest, { type: "resolve-workbook-row" }>;

export function batchCandidateWire({ referenceDigest, ...candidate }: BatchCandidate, multiple: boolean, workbookVersion: number) {
  return WorkbookReferenceRowCandidateWireSchema.parse({ ...candidate, ...(multiple ? { referenceDigest, workbookVersion } : {}) });
}

export function liveBatchCandidates(repositories: AuthorityRepositories, data: BatchRows, candidates: readonly BatchCandidate[]) {
  try {
    const books = new Map(data.sources.map(({ digest, value }) => {
      if (!("sheetId" in value.request)) throw new WorkbookLibraryError("WORKBOOK_VERSION_CONFLICT");
      return [digest, currentWorkbookAtRevision(repositories.workbooks, value.snapshot.libraryId, value.snapshot.version)] as const;
    }));
    return { state: "current" as const, numbered: candidates.map(candidate => {
      const current = books.get(candidate.referenceDigest);
      const index = current?.workbook.sheets.find(sheet => sheet.id === candidate.sheetId)?.rows.findIndex(row => row.id === candidate.rowId);
      if (current === undefined || index === undefined || index < 0) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
      return { wire: batchCandidateWire(candidate, data.sources.length > 1, current.version), rowNumber: index + 1 };
    }) };
  } catch (cause) {
    if (!expectedSourceChange(cause)) throw cause;
    return { state: "unavailable" as const };
  }
}

function batchSource(data: BatchRows | undefined, command: ReferenceCommand) {
  const anchor = data?.sources[0];
  const chosenDigest = command.payload.referenceDigest ?? (data !== undefined && data.sources.length === 1 ? anchor?.digest : undefined);
  const source = data?.sources.find(item => item.digest === chosenDigest);
  if (data === undefined || anchor === undefined || source === undefined) {
    rejectCommandRequest(command, "invalid-state", "The retained worksheet reference changed. Reload its row choices.");
  }
  const checkTarget = () => {
    if (command.target.gateId !== data.gateId
      || command.target.referenceDigest !== anchor.digest || command.target.libraryId !== anchor.value.snapshot.libraryId
      || command.target.typeId !== data.typeId || command.target.workbookVersion !== anchor.value.snapshot.version
      || (command.payload.referenceDigest === undefined) !== (data.sources.length === 1)
      || (command.payload.workbookVersion ?? (data.sources.length === 1 ? source.value.snapshot.version : undefined)) !== source.value.snapshot.version) {
      rejectCommandRequest(command, "invalid-state", "The retained worksheet reference changed. Reload its row choices.");
    }
  };
  checkTarget();
  return { source, data };
}

function resolveBatchReference(repositories: AuthorityRepositories, run: RunRecord, command: ReferenceCommand, capturedAt: string) {
  const { source, data } = batchSource(batchReferenceRows(repositories, run, false), command);
  const selections = batchReferenceSelections(repositories, run, data);
  const pending = data.pending.find(choice => choice.key === command.target.key);
  const candidate = pending?.candidates.find(candidate => candidate.referenceDigest === source.digest
    && candidate.sheetId === command.payload.sheetId && candidate.rowId === command.payload.rowId);
  if (candidate === undefined || selections.has(command.target.key)) rejectCommandRequest(command, "invalid-state", "This row is not an unresolved member of the retained worksheet.");
  if (liveBatchCandidates(repositories, data, [candidate]).state === "unavailable")
    rejectCommandRequest(command, "invalid-state", "The spreadsheet changed after the run captured it.");
  const refusal = data.choiceRefusal?.(command.target.key, candidate);
  if (refusal !== undefined) rejectCommandRequest(command, "invalid-state", refusal);
  const appended = repositories.timelineEvents.append({ schemaVersion: 1, eventId: deriveStableUuid("workbook-reference-row-selected", command.commandId),
    workflow: run.envelope.workflow, scope: { kind: "run", runId: run.envelope.runId }, occurredAt: capturedAt, recordedAt: capturedAt,
    retentionDate: localDatePart(new Date(capturedAt)), source: { kind: "native" }, payload: {
      kind: "workbook-reference-row-selected", runId: run.envelope.runId, workflow: run.envelope.workflow, attempt: data.sourceAttempt,
      traceId: run.envelope.traceId, gateId: data.gateId, commandId: command.commandId,
      referenceDigest: source.digest, checkpointDigest: data.checkpointDigest, key: command.target.key,
      sheetId: candidate.sheetId, rowId: candidate.rowId, at: capturedAt,
    } });
  if (appended.state === "queued") throw new Error("workbook-reference-row-selection-not-evidence");
  selections.set(command.target.key, { candidate, record: appended.record });
  const complete = completeBatchChoice(data, selections);
  return complete ?? { state: "pending" as const };
}

function rosterSource(run: RunRecord, command: ReferenceCommand) {
  const { roster, group, binding } = onboardingReference(run);
  const chosen = group.find(member => member.digest === (command.payload.referenceDigest ?? (group.length === 1 ? group[0]?.digest : undefined)));
  if (roster.state !== "resolve-required" || chosen === undefined || command.target.libraryId !== binding.workbookId || command.target.typeId !== binding.workbookType
    || command.target.referenceDigest !== binding.referenceDigest || command.target.key !== binding.rowKey.email
    || (command.payload.referenceDigest === undefined) !== (group.length === 1)) {
    rejectCommandRequest(command, "invalid-state", "The captured roster reference changed.");
  }
  return { chosen, binding, group };
}

export function resolveReference(repositories: AuthorityRepositories, command: ReferenceCommand, capturedAt: string) {
  const run = repositories.runs.get(command.target.runId);
  if (run === undefined || repositories.deletedRuns.get(command.target.runId) !== undefined || run.version !== command.target.expectedVersion
    || run.lifecycle.state !== "parked-gate" || run.lifecycle.gateId !== command.target.gateId) {
    rejectCommandRequest(command, "invalid-state", "The roster gate changed. Reload its row choice.");
  }
  if (isBatchReferenceWorkflow(run.envelope.workflow)) return resolveBatchReference(repositories, run, command, capturedAt);
  if (command.target.gateId !== ONBOARDING_ROSTER_GATE_ID) rejectCommandRequest(command, "invalid-state", "The roster gate changed. Reload its row choice.");
  return resolveRoster(repositories, run, command, capturedAt);
}

function resolveRoster(repositories: AuthorityRepositories, run: RunRecord, command: ReferenceCommand, capturedAt: string) {
  const { chosen, binding, group } = rosterSource(run, command);
  let sources: ReturnType<typeof liveRosterSources>;
  try { sources = liveRosterSources(repositories, group, binding.rowKey.email); }
  catch (cause) {
    if (!expectedSourceChange(cause)) throw cause;
    rejectCommandRequest(command, "invalid-state", cause.message);
  }
  const anchor = sources.find(source => source.member.digest === command.target.referenceDigest);
  const live = sources.find(source => source.member.digest === chosen.digest)?.live;
  if (anchor?.live.version !== command.target.workbookVersion || live === undefined) {
    rejectCommandRequest(command, "invalid-state", "The captured roster reference changed.");
  }
  const selected = live.candidates.find(candidate => candidate.sheetId === command.payload.sheetId && candidate.rowId === command.payload.rowId);
  const expectedVersion = command.payload.workbookVersion ?? command.target.workbookVersion;
  if (live.version !== expectedVersion || selected === undefined || group.length > 1 && command.payload.workbookVersion === undefined) {
    rejectCommandRequest(command, "invalid-state", "The live roster row changed. Reload its row choice.");
  }
  try {
    const row = onboardingRosterRow({ ...binding, workbookId: chosen.value.snapshot.libraryId, referenceDigest: chosen.digest,
      workbookVersion: live.version, capturedAt }, selected);
    return { schemaHash: deriveSchemaHash(OnboardingRosterChoiceSchema, "output"), value: { decision: "selected" as const, row } };
  } catch (cause) {
    if (!(cause instanceof z.ZodError)) throw cause;
    rejectCommandRequest(command, "invalid-state", "The live roster name values are invalid. Correct the workbook before choosing its row.");
  }
}

function originalOperation(repositories: AuthorityRepositories, command: RowCommand) {
  const run = repositories.runs.get(command.target.runId);
  if (run === undefined || repositories.deletedRuns.get(command.target.runId) !== undefined || run.version !== command.target.expectedVersion) {
    rejectCommandRequest(command, "invalid-state", "The workbook run changed. Reload its row choice.");
  }
  const entries = capturedOperations(repositories, run);
  const original = entries.find(entry => entry.libraryId === command.target.libraryId && entry.operation.operationId === command.target.operationId);
  if (original === undefined || original.receipt.state !== "resolve-required" || resolvingEntry(entries, original) !== undefined
    || sha256Hex(canonicalJsonStringify(original.receipt)) !== command.target.receiptDigest) {
    rejectCommandRequest(command, "invalid-state", "The retained workbook choice changed.");
  }
  const reference = referenceOfOperation(run, original);
  const change = original.operation.change;
  if (change.kind !== "patch" && change.kind !== "add") throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  return { run, original, reference, change };
}

export function resolve(deps: RunWorkbookServiceDeps, repositories: AuthorityRepositories, command: RowCommand): WorkbookOperationReceipt {
  const { run, original, reference, change } = originalOperation(repositories, command);
  let live: ReturnType<typeof liveOperationCandidates>;
  try { live = liveOperationCandidates(repositories, reference, original, change.key); }
  catch (cause) {
    if (!expectedSourceChange(cause)) throw cause;
    rejectCommandRequest(command, "invalid-state", "The captured workbook source changed. Reload its row choice.");
  }
  if (live.version !== command.target.workbookVersion || !live.candidates.some(candidate => candidate.sheetId === command.payload.sheetId && candidate.rowId === command.payload.rowId)) {
    rejectCommandRequest(command, "invalid-state", "The live workbook row changed. Reload its row choice.");
  }
  if (original.operation.source.kind !== "run" && original.operation.source.kind !== "run-reference") throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  const receipt = writeRecordedRunWorkbook(repositories.workbooks, deps.clock, { source: original.operation.source, libraryId: original.libraryId,
    operationId: deriveStableUuid("run-workbook-row-resolution", command.commandId) }, { kind: "patch", key: change.key, values: change.values,
      expectedVersion: live.version, selection: { ...command.payload, expectedVersion: live.version },
      resolves: { operationId: original.operation.operationId, receiptDigest: command.target.receiptDigest } });
  if (receipt.state !== "applied") rejectCommandRequest(command, "invalid-state", "The selected row cannot accept the captured change; operator-owned cells remain protected.");
  appendReceipt(repositories, run, receipt, command.commandId);
  return receipt;
}
