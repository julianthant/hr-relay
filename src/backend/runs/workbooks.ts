import type { z } from "zod";
import type { AuthorityRepositories } from "../storage/sqlite/authority-repositories.js";
import type { WorkbookOperationRecord } from "../../models/dashboard/workbooks.js";
import { ActionDescriptorWireSchema, type ActionDescriptorWire } from "../../models/dashboard/actions.js";
import type { RunDecisionWire } from "../../models/dashboard/run-decision.js";
import { spreadsheetField } from "../../models/fields/workbook-fields.js";
import { projectDecision } from "./decisions/project-decision.js";
import type { DecisionAnswerer } from "./decisions/decision-answer.js";
import { NativeRunEventWireSchema, RunWorkbookWritesWireSchema, WorkbookReferenceRowCandidateWireSchema, RunWorkbookReferenceChoiceWireSchema, type RunWorkbookReferenceChoiceWire, type RunWorkbookWritesWire } from "../../models/dashboard/run-detail.js";
import type { RunRecord } from "../../models/run/record.js";
import { matchesRegisteredWorkflow } from "./workbook-sources.js";
import type { AnyWorkflowDescriptor } from "../../workflow-kit/workflow.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { WorkbookLibraryError } from "../workbooks/workbook-library-error.js";
import { ONBOARDING_ROSTER_GATE_ID } from "../../models/workflows/onboarding/roster.js";
import { batchReferenceRows, isBatchReferenceWorkflow } from "./workbook-references.js";
import { onboardingReference, pendingReferenceNative, queuedReferenceNative } from "./workbook-events.js";
import { authenticateOnboardingRosterExecution, authenticateBatchReferenceExecution, batchReferenceSelections } from "./workbook-audit.js";
import { referenceOfOperation, rowAnswer, operationEventId, capturedOperations, resolvingEntry, readRosterSources, liveOperationCandidates, expectedSourceChange } from "./workbook-operations.js";
import { resolveReference, resolve, liveBatchCandidates, batchCandidateWire } from "./workbook-resolution.js";
import { write, writeCopies } from "./workbook-writes.js";
import { read, readReferenceFields, type RunWorkbookServiceDeps } from "./workbook-reads.js";

type PickCandidate = Readonly<{ sheetId: string; rowId: string; label: string; rowNumber?: number;
  referenceDigest?: string; workbookVersion?: number;
  values?: z.infer<typeof WorkbookReferenceRowCandidateWireSchema>["values"] }>;

export function rowPickDecision(type: "pick-row" | "workbook-row", title: string, action: ActionDescriptorWire, candidates: readonly PickCandidate[]): RunDecisionWire {
  const fields = candidates[0]?.values?.map(({ fieldId }) => fieldId) ?? [];
  const numbers = candidates.flatMap(({ rowNumber }) => rowNumber === undefined ? [] : [rowNumber]);
  const typed = numbers.length === candidates.length && new Set(numbers).size === numbers.length;
  return projectDecision(type, [{ id: "confirm", send: { via: "action", actionKey: action.key },
    ...(action.kind === "command" && action.confirm !== undefined ? { confirm: action.confirm } : {}),
    input: { kind: "candidate", table: {
      title,
      columns: [{ id: "row", label: "Row" }, ...fields.map(fieldId => ({ id: fieldId, label: spreadsheetField(fieldId).label }))],
      rows: candidates.map(candidate => ({ id: candidate.referenceDigest === undefined ? `${candidate.sheetId}/${candidate.rowId}` : `${candidate.referenceDigest}/${candidate.sheetId}/${candidate.rowId}`,
        name: candidate.label, sheetId: candidate.sheetId, rowId: candidate.rowId,
        ...(candidate.rowNumber === undefined ? {} : { rowNumber: candidate.rowNumber }),
        cells: [{ columnId: "row", value: candidate.label }, ...(candidate.values ?? []).map(({ fieldId, value }) => ({ columnId: fieldId, value: value === null ? "" : typeof value === "object" ? value.value : String(value) }))] })),
      ...(typed ? { typed: { label: "Enter row number", placeholder: "Row number", pattern: "^[1-9]\\d*$" } } : {}),
    } } }], { title: type === "pick-row" ? "Which row should Relay use?" : "Which row should Relay update?", context: `${candidates.length} rows match this person.` });
}

function unavailableChoice(run: RunRecord, gateId: string, answerable: boolean) {
  const waiting = run.lifecycle.state === "parked-gate" && run.lifecycle.gateId === gateId;
  return { state: "unavailable" as const, code: waiting && !answerable ? "WORKBOOK_RUN_OUTDATED" as const : "WORKBOOK_ROW_CHOICE_UNAVAILABLE" as const, candidates: [] };
}

function buildBatchReferenceChoices(repositories: AuthorityRepositories, run: RunRecord, answerable: boolean, answer: DecisionAnswerer | undefined): RunWorkbookReferenceChoiceWire[] {
  const retained = run.lifecycle.state === "terminal";
  const data = batchReferenceRows(repositories, run, retained);
  if (data === undefined) return [];
  const execution = authenticateBatchReferenceExecution(repositories, run, data, { retained });
  const owner = execution === undefined ? run : repositories.runs.get(execution.gate.runId);
  if (owner === undefined) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  const source = owner.envelope.runId === run.envelope.runId ? data : batchReferenceRows(repositories, owner, retained);
  const anchor = data.sources[0];
  if (source === undefined || anchor === undefined) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  const selections = batchReferenceSelections(repositories, owner, source), multiple = data.sources.length > 1;
  return data.pending.map(({ key, reason, title, candidates }) => {
    const base = { libraryId: anchor.value.snapshot.libraryId, typeId: data.typeId, referenceDigest: anchor.digest, key, reason };
    const selected = selections.get(key);
    if (selected !== undefined) {
      const event = selected.record.payload;
      const chosen = data.sources.find(item => item.digest === selected.candidate.referenceDigest);
      if (event.kind !== "workbook-reference-row-selected" || chosen === undefined) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
      const native = owner.envelope.runId !== run.envelope.runId ? queuedReferenceNative(repositories, run)
        : NativeRunEventWireSchema.parse({ eventId: selected.record.eventId, order: selected.record.cursor, runId: run.envelope.runId,
          attempt: event.attempt, traceId: run.envelope.traceId, spanPath: run.envelope.traceId, nodeId: event.gateId });
      const picked = batchCandidateWire(selected.candidate, multiple, chosen.value.snapshot.version);
      return RunWorkbookReferenceChoiceWireSchema.parse({ ...base, native,
        resolution: { state: "resolved", workbookVersion: chosen.value.snapshot.version, resolvedAt: event.at, selected: picked,
          ...(answer === undefined ? {} : { answer: answer(event.commandId, { id: "confirm", label: picked.label }, event.at) }) } });
    }
    const native = pendingReferenceNative(repositories, run, data.gateId);
    if (!answerable || run.lifecycle.state !== "parked-gate" || run.lifecycle.gateId !== data.gateId || candidates.length === 0) {
      return RunWorkbookReferenceChoiceWireSchema.parse({ ...base, native,
        resolution: unavailableChoice(run, data.gateId, answerable) });
    }
    const target = { runId: run.envelope.runId, expectedVersion: run.version, libraryId: base.libraryId, typeId: base.typeId,
      referenceDigest: anchor.digest, key, workbookVersion: anchor.value.snapshot.version, gateId: data.gateId };
    const action = ActionDescriptorWireSchema.parse({
      kind: "command", key: "resolve-workbook-reference-row", command: "resolve-workbook-reference-row", label: "Choose a worksheet row",
      intent: "primary", icon: "resolve", placement: ["review"], expectedVersion: run.version, referenceTarget: target,
      confirm: { title: "Use this worksheet row", body: "The batch continues once every person has a row.", confirmLabel: "Use row", tone: "neutral" },
    });
    const { state, numbered } = liveBatchCandidates(repositories, data, candidates);
    if (state === "unavailable") return RunWorkbookReferenceChoiceWireSchema.parse({ ...base, native,
      resolution: { state: "unavailable", code: "WORKBOOK_ROW_CHOICE_UNAVAILABLE", candidates: [] } });
    const picks = numbered.map(item => ({ ...item.wire, rowNumber: item.rowNumber }));
    return RunWorkbookReferenceChoiceWireSchema.parse({ ...base, native, resolution: { state: "available", target, candidates: numbered.map(item => item.wire), action,
      decision: rowPickDecision("pick-row", title, action, picks) } });
  });
}

function rosterPicks(repositories: AuthorityRepositories, { group, binding, reference }: ReturnType<typeof onboardingReference>) {
  let picks: PickCandidate[];
  let anchorVersion: number | undefined;
  try {
    const read = readRosterSources(repositories, group, binding.rowKey.email);
    if (read.state === "changed") return { state: "unavailable" as const, code: "WORKBOOK_ROSTER_CHANGED" as const, candidates: [] };
    picks = read.sources.flatMap(({ member, live }) => {
      if (member.digest === reference.digest) anchorVersion = live.version;
      return live.candidates.map(match => ({ sheetId: match.sheetId, rowId: match.rowId,
          label: match.label,
          rowNumber: match.rowNumber,
          ...(group.length > 1 ? { referenceDigest: member.digest, workbookVersion: live.version } : {}),
          values: member.value.request.fields.map(fieldId => ({ fieldId, value: match.values[fieldId] })) }));
    });
  } catch (cause) {
    if (!expectedSourceChange(cause)) throw cause;
    return { state: "unavailable" as const, code: "WORKBOOK_ROW_CHOICE_UNAVAILABLE" as const, candidates: [] };
  }
  return { state: "current" as const, picks, anchorVersion };
}

function buildReferenceChoices(repositories: AuthorityRepositories, run: RunRecord, answerable: boolean, answer: DecisionAnswerer | undefined) {
  if (isBatchReferenceWorkflow(run.envelope.workflow)) return buildBatchReferenceChoices(repositories, run, answerable, answer);
  if (run.envelope.workflow !== "onboarding") return [];
  const onboarding = onboardingReference(run);
  const { roster, reference, group, binding } = onboarding;
  if (roster.state === "resolved") return [];
  const base = { libraryId: binding.workbookId, typeId: binding.workbookType, referenceDigest: reference.digest,
    key: binding.rowKey.email, reason: roster.reason };
  const choice = authenticateOnboardingRosterExecution(repositories, run);
  if (choice !== undefined) return resolvedRoster({ repositories, run, answer, choice, group, base });
  const native = pendingReferenceNative(repositories, run);
  if (!answerable || run.lifecycle.state !== "parked-gate" || run.lifecycle.gateId !== ONBOARDING_ROSTER_GATE_ID) {
    return [{ ...base, native, resolution: unavailableChoice(run, ONBOARDING_ROSTER_GATE_ID, answerable) }];
  }
  const available = rosterPicks(repositories, onboarding);
  if (available.state === "unavailable") return [{ ...base, native, resolution: available }];
  const { picks, anchorVersion } = available;
  const candidates = picks.map(({ rowNumber: _rowNumber, ...candidate }) => candidate);
  if (candidates.length === 0 || anchorVersion === undefined) return [{ ...base, native, resolution: { state: "unavailable", code: "WORKBOOK_ROW_CHOICE_UNAVAILABLE", candidates: [] } }];
  const target = { runId: run.envelope.runId, expectedVersion: run.version, libraryId: binding.workbookId,
    typeId: binding.workbookType, referenceDigest: reference.digest, key: binding.rowKey.email,
    workbookVersion: anchorVersion, gateId: ONBOARDING_ROSTER_GATE_ID };
  const action = ActionDescriptorWireSchema.parse({
    kind: "command", key: "resolve-workbook-reference-row", command: "resolve-workbook-reference-row", label: "Choose a roster row",
    intent: "primary", icon: "resolve", placement: ["review"], expectedVersion: run.version, referenceTarget: target,
    confirm: { title: "Use this roster row", confirmLabel: "Use row", tone: "neutral" },
  });
  const sheets = new Set(picks.map(({ sheetId }) => sheetId));
  const sheet = sheets.size === 1 ? reference.value.snapshot.worksheets.find(candidate => sheets.has(candidate.sheetId)) : undefined;
  return [{ ...base, native, resolution: { state: "available", target, candidates, action,
    decision: rowPickDecision("pick-row", sheet?.name ?? "Roster rows", action, picks) } }];
}

function resolvedRoster({ repositories, run, answer, choice, group, base }: {
  repositories: AuthorityRepositories; run: RunRecord; answer?: DecisionAnswerer;
  choice: NonNullable<ReturnType<typeof authenticateOnboardingRosterExecution>>;
  group: ReturnType<typeof onboardingReference>["group"];
  base: Pick<z.input<typeof RunWorkbookReferenceChoiceWireSchema>, "libraryId" | "typeId" | "referenceDigest" | "key" | "reason">;
}) {
  const { row } = choice;
  const { legalName, livedName } = row.references;
  const values = [{ fieldId: "email", value: row.binding.rowKey.email }, { fieldId: "fullName", value: legalName }, { fieldId: "livedName", value: livedName }];
  const chosen = group.find(member => member.digest === row.binding.referenceDigest);
  const sheet = chosen?.value.snapshot.worksheets.find(sheet => sheet.sheetId === row.binding.sheetId);
  if (sheet === undefined) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  const label = `${sheet.name} · ${legalName}`;
  return [{ ...base, native: choice.gate.runId === run.envelope.runId ? choice.native : queuedReferenceNative(repositories, run),
    resolution: { state: "resolved", workbookVersion: row.binding.workbookVersion, resolvedAt: choice.gate.resolvedAt,
    selected: { sheetId: row.binding.sheetId, rowId: row.binding.rowId, label, values,
      ...(group.length > 1 ? { referenceDigest: row.binding.referenceDigest, workbookVersion: row.binding.workbookVersion } : {}) },
    ...(answer === undefined || "source" in choice.gate ? {} : { answer: answer(choice.gate.commandId, { id: "confirm", label }, choice.gate.resolvedAt) }) } }];
}

function operationNative(repositories: AuthorityRepositories, run: RunRecord, entry: WorkbookOperationRecord) {
  const event = repositories.timelineEvents.get(operationEventId(run.envelope.runId, entry.libraryId, entry.operation.operationId));
  if (event?.payload.kind !== "workbook-write-recorded" || event.payload.runId !== run.envelope.runId
    || event.payload.attempt > run.envelope.attempt || event.payload.traceId !== run.envelope.traceId
    || event.payload.receiptDigest !== sha256Hex(canonicalJsonStringify(entry.receipt))) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  const native = { eventId: event.eventId, order: event.cursor, runId: run.envelope.runId,
    attempt: event.payload.attempt, traceId: event.payload.traceId, spanPath: run.envelope.traceId };
  return native;
}

export function buildRunWorkbookSection(repositories: AuthorityRepositories, run: RunRecord, answer?: DecisionAnswerer,
  descriptor?: AnyWorkflowDescriptor): RunWorkbookWritesWire {
  const entries = capturedOperations(repositories, run);
  const answerable = descriptor === undefined || matchesRegisteredWorkflow(run, descriptor);
  return RunWorkbookWritesWireSchema.parse({ runId: run.envelope.runId, referenceChoices: buildReferenceChoices(repositories, run, answerable, answer), operations: entries.map(entry => {
    const native = operationNative(repositories, run, entry);
    const base = { receipt: entry.receipt, native };
    if (entry.receipt.state !== "resolve-required") return { ...base, resolution: { state: "not-required" } };
    const resolving = resolvingEntry(entries, entry);
    if (resolving !== undefined) return { ...base, resolution: { state: "resolved", ...(answer === undefined ? {} : { answer: rowAnswer(repositories, run, resolving, answer) }) } };
    const reference = referenceOfOperation(run, entry);
    const change = entry.operation.change;
    if (change.kind !== "patch" && change.kind !== "add") throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
    let live: ReturnType<typeof liveOperationCandidates>;
    try { live = liveOperationCandidates(repositories, reference, entry, change.key); }
    catch (cause) {
      if (!expectedSourceChange(cause)) throw cause;
      return { ...base, resolution: { state: "unavailable", code: "WORKBOOK_ROW_CHOICE_UNAVAILABLE" } };
    }
    if (live.candidates.length === 0) return { ...base, resolution: { state: "unavailable", code: "WORKBOOK_ROW_CHOICE_UNAVAILABLE" } };
    const target = { runId: run.envelope.runId, expectedVersion: run.version, libraryId: entry.libraryId,
      operationId: entry.operation.operationId, receiptDigest: sha256Hex(canonicalJsonStringify(entry.receipt)), workbookVersion: live.version };
    const action = ActionDescriptorWireSchema.parse({
      kind: "command", key: "resolve-workbook-row", command: "resolve-workbook-row", label: "Choose a row", intent: "primary", icon: "resolve",
      placement: ["review"], expectedVersion: run.version, workbookTarget: target,
      confirm: { title: "Apply the change to this row", confirmLabel: "Apply change", tone: "neutral" },
    });
    return { ...base, resolution: { state: "available", target, candidates: live.candidates.map(({ sheetId, rowId, label }) => ({ sheetId, rowId, label })), action,
      decision: rowPickDecision("workbook-row", "Matching rows", action, live.candidates.map(({ sheetId, rowId, label, rowNumber }) => ({ sheetId, rowId, label, rowNumber }))) } };
  }) });
}

export function createRunWorkbookService(deps: RunWorkbookServiceDeps) {
  return Object.freeze({
    read: read.bind(undefined, deps),
    readReferenceFields: readReferenceFields.bind(undefined, deps),
    resolveReference,
    write: write.bind(undefined, deps),
    writeCopies: writeCopies.bind(undefined, deps),
    resolve: resolve.bind(undefined, deps),
  });
}

export { workbookInputBinding, workbookStartChildInput } from "./workbook-input.js";
export { authenticateOnboardingRosterChoice, authenticateOnboardingRosterExecution,
  authenticateWorkbookReferenceChoice, authenticateWorkbookReferenceExecution } from "./workbook-audit.js";
