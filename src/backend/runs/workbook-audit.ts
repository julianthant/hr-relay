import type { CommandAuditRecord } from "../../rules/commands/commands.js";
import { readTimelineRecords } from "../storage/events/timeline-reader.js";
import type { AuthorityRepositories } from "../storage/sqlite/authority-repositories.js";
import { schemaBoundValueSchema, deriveSchemaHash } from "../../models/validation/schema-bound-value.js";
import type { RunRecord } from "../../models/run/record.js";
import { deriveStableUuid, lifecycleCommandId } from "../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { WorkbookLibraryError } from "../workbooks/workbook-library-error.js";
import { ONBOARDING_ROSTER_GATE_ID, OnboardingRosterChoiceSchema } from "../../models/workflows/onboarding/roster.js";
import { deriveGateResultCheckpointFingerprint, type GateResultRecord } from "../../models/workflow/gates.js";
import { readContinuationGate, RunContinuationRefusedError, validateRunContinuation } from "../storage/sqlite/run-continuation.js";
import { batchReferenceGateId, batchReferenceRows, isBatchReferenceWorkflow, type BatchRows, type BatchSelection } from "./workbook-references.js";
import { onboardingReference, referenceNative } from "./workbook-events.js";

function requireGateTransition(gate: GateResultRecord, audit: CommandAuditRecord | undefined) {
  const change = audit?.versionChanges[0];
  if (!("commandId" in gate) || audit?.completedAt !== gate.resolvedAt || audit.request.commandId !== gate.commandId
    || audit.versionChanges.length !== 1 || change?.target.family !== "gate" || change.target.runId !== gate.runId
    || change.target.gateId !== gate.gateId || Number(change.before) !== gate.expectedVersion || change.after !== gate.expectedVersion + 1) {
    throw new RunContinuationRefusedError("recheck-gate-approval-unproved");
  }
}

export function authenticateOnboardingRosterChoice(repositories: AuthorityRepositories, run: RunRecord, gate: GateResultRecord, purpose?: "recheck") {
  const { roster, reference, group, binding } = onboardingReference(run);
  const row = schemaBoundValueSchema(OnboardingRosterChoiceSchema, deriveSchemaHash(OnboardingRosterChoiceSchema, "output")).parse(gate.result).value.row;
  const command = "commandId" in gate ? repositories.commands.get(gate.commandId) : undefined;
  const audit = "commandId" in gate ? repositories.commandAudits.findByCommand(gate.commandId) : undefined;
  if (purpose === "recheck") requireGateTransition(gate, audit);
  const eventId = "commandId" in gate ? lifecycleCommandId("timeline-gate-resolved", gate.commandId) : undefined;
  const recorded = eventId === undefined ? undefined : repositories.timelineEvents.get(eventId);
  const native = recorded?.payload.kind === "span" && recorded.payload.event.t === "gate.resolved" ? recorded.payload.event : undefined;
  const checkNativeRecord = () => {
    if (recorded?.source.kind !== "native" || recorded.eventId !== eventId || recorded.scope.kind !== "run" || recorded.scope.runId !== run.envelope.runId
      || recorded.workflow !== run.envelope.workflow || native === undefined || native.runId !== gate.runId) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
    const checkNativeEvent = () => {
      if (native.workflow !== run.envelope.workflow || native.traceId !== run.envelope.traceId || native.gate !== gate.gateId
        || native.attempt > run.envelope.attempt || native.ts !== gate.resolvedAt || recorded.occurredAt !== gate.resolvedAt
        || native.resultHash !== sha256Hex(`hrauto:gate-resolved-span:v1\0${canonicalJsonStringify(gate.result)}`)) {
        throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
      }
    };
    checkNativeEvent();
  };
  checkNativeRecord();
  if (roster.state !== "resolve-required" || gate.runId !== run.envelope.runId || gate.gateId !== ONBOARDING_ROSTER_GATE_ID
    || gate.nodeId !== ONBOARDING_ROSTER_GATE_ID || !("resolvedBy" in gate)
    || gate.checkpointFingerprint !== deriveGateResultCheckpointFingerprint(gate.result)) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  const checkCommand = () => {
    if (command?.family !== "run" || command.type !== "resolve-workbook-reference-row"
      || command.target.runId !== gate.runId || command.target.gateId !== gate.gateId || command.target.expectedVersion !== gate.expectedVersion
      || command.requestedBy !== gate.resolvedBy || command.target.referenceDigest !== binding.referenceDigest
      || command.target.libraryId !== binding.workbookId || command.target.typeId !== binding.workbookType || command.target.key !== binding.rowKey.email) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
    const checkRow = () => {
      if (row.binding.referenceDigest !== (command.payload.referenceDigest ?? reference.digest)
        || !group.some(candidate => candidate.digest === row.binding.referenceDigest && candidate.value.snapshot.libraryId === row.binding.workbookId
          && candidate.value.snapshot.worksheets.some(sheet => sheet.sheetId === row.binding.sheetId))
        || row.binding.workbookType !== binding.workbookType
        || row.binding.rowKey.email !== binding.rowKey.email
        || row.binding.workbookVersion !== (command.payload.workbookVersion ?? command.target.workbookVersion)
        || row.binding.capturedAt !== gate.resolvedAt || row.binding.sheetId !== command.payload.sheetId || row.binding.rowId !== command.payload.rowId) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
    };
    checkRow();
    const checkAudit = () => {
      if (audit?.result.state !== "applied" || audit.result.commandId !== command.commandId || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(command)) {
        throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
      }
    };
    checkAudit();
  };
  checkCommand();
  return { row, native: referenceNative(run, recorded) };
}

export function authenticateOnboardingRosterExecution(repositories: AuthorityRepositories, run: RunRecord, purpose?: "recheck") {
  if (run.envelope.workflow !== "onboarding") return;
  const { roster } = onboardingReference(run);
  validateRunContinuation(repositories, run.envelope);
  const gate = readContinuationGate(repositories, run.envelope, ONBOARDING_ROSTER_GATE_ID);
  if (gate === undefined) {
    if (roster.state === "resolve-required" && run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done") {
      throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
    }
    return;
  }
  if (roster.state !== "resolve-required") throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  const source = repositories.runs.get(gate.runId);
  if (source === undefined || source.input.workbookReferences === undefined || run.input.workbookReferences === undefined
    || canonicalJsonStringify(source.input.parsed) !== canonicalJsonStringify(run.input.parsed)
    || canonicalJsonStringify(source.input.workbookReferences) !== canonicalJsonStringify(run.input.workbookReferences)) {
    throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  }
  return { ...authenticateOnboardingRosterChoice(repositories, source, gate, purpose), gate };
}

function authenticateBatchReferenceChoice(repositories: AuthorityRepositories, run: RunRecord, gate: GateResultRecord,
  { retained, purpose }: WorkbookAuditOptions = { retained: false }) {
  const data = batchReferenceRows(repositories, run, retained);
  if (data === undefined || !("commandId" in gate)) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  const complete = completeBatchChoice(data, batchReferenceSelections(repositories, run, data));
  const command = repositories.commands.get(gate.commandId), audit = repositories.commandAudits.findByCommand(gate.commandId);
  if (purpose === "recheck") requireGateTransition(gate, audit);
  const recorded = repositories.timelineEvents.get(lifecycleCommandId("timeline-gate-resolved", gate.commandId));
  const event = recorded?.payload.kind === "span" && recorded.payload.event.t === "gate.resolved" ? recorded.payload.event : undefined;
  const checkGate = () => {
    if (complete === undefined || gate.runId !== run.envelope.runId || gate.gateId !== data.gateId || String(gate.nodeId) !== String(gate.gateId)
      || gate.checkpointFingerprint !== deriveGateResultCheckpointFingerprint(gate.result)
      || canonicalJsonStringify(gate.result) !== canonicalJsonStringify(complete)) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
    const checkCommand = () => {
      if (command?.family !== "run"
        || command.type !== "resolve-workbook-reference-row" || command.target.runId !== gate.runId || command.target.gateId !== gate.gateId
        || command.target.expectedVersion !== gate.expectedVersion || command.requestedBy !== gate.resolvedBy || audit?.result.state !== "applied"
        || audit.completedAt !== gate.resolvedAt
        || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(command)) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
      const checkEvent = () => {
        if (event === undefined || event.gate !== gate.gateId || event.ts !== gate.resolvedAt
          || event.resultHash !== sha256Hex(`hrauto:gate-resolved-span:v1\0${canonicalJsonStringify(gate.result)}`)
          || recorded === undefined) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
        if (audit.result.commandId !== gate.commandId) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
        return { native: referenceNative(run, recorded) };
      };
      return checkEvent();
    };
    return checkCommand();
  };
  return checkGate();
}

export function authenticateWorkbookReferenceChoice(repositories: AuthorityRepositories, run: RunRecord, gate: GateResultRecord) {
  return isBatchReferenceWorkflow(run.envelope.workflow) ? authenticateBatchReferenceChoice(repositories, run, gate)
    : authenticateOnboardingRosterChoice(repositories, run, gate);
}

export function authenticateWorkbookReferenceExecution(repositories: AuthorityRepositories, run: RunRecord, purpose?: "recheck") {
  if (!isBatchReferenceWorkflow(run.envelope.workflow)) return authenticateOnboardingRosterExecution(repositories, run, purpose);
  const retained = run.lifecycle.state === "terminal";
  return authenticateBatchReferenceExecution(repositories, run, batchReferenceRows(repositories, run, retained), { retained, purpose });
}

type WorkbookAuditOptions = { retained: boolean; purpose?: "recheck" | undefined };

export function authenticateBatchReferenceExecution(repositories: AuthorityRepositories, run: RunRecord, data: BatchRows | undefined, options: WorkbookAuditOptions) {
  validateRunContinuation(repositories, run.envelope);
  const gateId = batchReferenceGateId(run.envelope.workflow);
  const gate = readContinuationGate(repositories, run.envelope, gateId);
  if (gate === undefined) {
    if (data !== undefined && run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done") throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
    return;
  }
  const source = repositories.runs.get(gate.runId);
  if (source === undefined || canonicalJsonStringify(source.input.parsed) !== canonicalJsonStringify(run.input.parsed)
    || canonicalJsonStringify(source.input.workbookReferences) !== canonicalJsonStringify(run.input.workbookReferences)) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  return { ...authenticateBatchReferenceChoice(repositories, source, gate, options), gate };
}

export function batchReferenceSelections(repositories: AuthorityRepositories, run: RunRecord, data: BatchRows) {
  const selections = new Map<string, BatchSelection>();
  const anchor = data.sources[0];
  for (const record of readTimelineRecords(repositories.timelineEvents, 0, run.envelope.runId).records) {
    const event = record.payload;
    if (event.kind !== "workbook-reference-row-selected" || event.attempt < data.sourceAttempt) continue;
    const command = repositories.commands.get(event.commandId), audit = repositories.commandAudits.findByCommand(event.commandId);
    const choice = data.pending.find(choice => choice.key === event.key);
    const source = data.sources.find(item => item.digest === event.referenceDigest);
    const referenceCommand = command?.type === "resolve-workbook-reference-row" ? command : undefined;
    const chosenDigest = referenceCommand?.payload.referenceDigest ?? (data.sources.length === 1 ? anchor?.digest : undefined);
    const candidate = choice?.candidates.find(candidate => candidate.referenceDigest === event.referenceDigest && candidate.sheetId === event.sheetId && candidate.rowId === event.rowId);
    const checkScope = () => {
      if (record.source.kind !== "native" || record.scope.kind !== "run" || record.scope.runId !== run.envelope.runId
        || record.workflow !== run.envelope.workflow || event.runId !== run.envelope.runId || event.workflow !== run.envelope.workflow
        || event.traceId !== run.envelope.traceId || event.attempt !== data.sourceAttempt
        || event.gateId !== data.gateId) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
      const checkSource = () => {
        if (anchor === undefined || source === undefined || chosenDigest !== event.referenceDigest || event.checkpointDigest !== data.checkpointDigest
          || record.occurredAt !== event.at || record.recordedAt !== event.at
          || record.eventId !== deriveStableUuid("workbook-reference-row-selected", event.commandId)) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
        const checkTarget = () => {
          if (command?.family !== "run"
            || command.type !== "resolve-workbook-reference-row" || command.target.runId !== event.runId || command.target.gateId !== event.gateId
            || command.target.key !== event.key || command.target.referenceDigest !== anchor.digest
            || command.target.libraryId !== anchor.value.snapshot.libraryId || command.target.typeId !== data.typeId
            || command.target.workbookVersion !== anchor.value.snapshot.version) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
          const checkSelection = () => {
            if ((command.payload.referenceDigest === undefined) !== (data.sources.length === 1)
              || (command.payload.workbookVersion ?? (data.sources.length === 1 ? source.value.snapshot.version : undefined)) !== source.value.snapshot.version
              || command.payload.sheetId !== event.sheetId || command.payload.rowId !== event.rowId || audit?.result.state !== "applied"
              || audit.completedAt !== event.at
              || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(command) || candidate === undefined
              || selections.has(event.key)) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
            if (audit.result.commandId !== event.commandId) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
            selections.set(event.key, { candidate, record });
          };
          checkSelection();
        };
        checkTarget();
      };
      checkSource();
    };
    checkScope();
  }
  return selections;
}

export function completeBatchChoice(data: BatchRows, selections: ReadonlyMap<string, BatchSelection>) {
  return data.pending.every(({ key }) => selections.has(key)) ? data.complete(selections) : undefined;
}
