import { randomUUID } from "node:crypto";
import type { z } from "zod";
import type { AssistantAcceptedTurn, AssistantProposalRow, AssistantProposalSnapshot } from "../../models/dashboard/assistant.js";
import { ERROR_CATALOG, ErrorCatalogCodeSchema, type ErrorCatalogCode } from "../../models/failures/error-catalog.js";
import { AssistantCommandAttributionSchema, StartCommandRequestSchema, type CommandRejectionCodeSchema, type CommandRequest, type CommandResult } from "../../rules/commands/commands.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import type { AnyWorkflowDescriptor } from "../../workflow-kit/workflow.js";
import { rejectCommandRequest } from "../runs/commands/command-refusal.js";
import { requireTrustRun } from "../runs/trust/run-reader.js";
import { AssistantAuthorizationError } from "./authorization.js";
import { AssistantToolRefusal } from "./plugins/plugin.js";
import { runActionCommand } from "./run-action-proposals.js";
import { activeProposalConflict, guardsStart, proposalDuplicates, proposalSubject, type ProposalDuplicate } from "./proposal-guard.js";
import type { AssistantTypedProposalPorts } from "./typed-proposals.js";
import { PDF_START_WORKFLOWS } from "./proposal-display.js";
import { refuse, same, type StartEntry, duplicateReview, unreviewedDuplicate, startBinding, ActiveStartRefusal, startable, rerunSource, planOne } from "./proposal-planning.js";

const ROW_REJECTION: Readonly<Record<z.infer<typeof CommandRejectionCodeSchema>, ErrorCatalogCode>> = {
  OCR_REVIEW_REFUSED: "OCR_REVIEW_REFUSED", RUN_CONTINUATION_REFUSED: "RUN_CONTINUATION_REFUSED", RUN_RESUME_AWAITS_RETRIED_MEMBERS: "RUN_RESUME_AWAITS_RETRIED_MEMBERS", WORKER_PAUSE_SETTLING: "WORKER_PAUSE_SETTLING",
  RUN_START_RESTART_REQUIRED: "RUN_START_RESTART_REQUIRED", SAMPLE_RUN_REFUSED: "SAMPLE_RUN_REFUSED",
  RUN_CANCEL_SAVE_UNRESOLVED: "RUN_CANCEL_SAVE_UNRESOLVED",
  RUN_DELETE_SAVE_UNRESOLVED: "RUN_DELETE_SAVE_UNRESOLVED", RUN_START_ITEM_RAN_AGAIN: "RUN_START_ITEM_RAN_AGAIN",
  RUN_START_FAILED: "RUN_START_FAILED",
  RUN_START_PLAN_EXPIRED: "RUN_START_PLAN_EXPIRED", RUN_START_READINESS_BLOCKED: "RUN_START_READINESS_BLOCKED", RUN_START_READINESS_UNAVAILABLE: "RUN_START_READINESS_UNAVAILABLE",
  RUN_START_READINESS_CHANGED: "RUN_START_READINESS_CHANGED", PREFLIGHT_EVIDENCE_EXPIRED: "PREFLIGHT_EVIDENCE_EXPIRED", PREFLIGHT_TIMEOUT: "PREFLIGHT_TIMEOUT",
  "invalid-state": "ASSISTANT_ROW_INVALID_STATE", "target-not-found": "ASSISTANT_ROW_TARGET_GONE", "target-deleted": "ASSISTANT_ROW_TARGET_GONE",
  "policy-refused": "ASSISTANT_ROW_POLICY_REFUSED", "capability-unavailable": "ASSISTANT_ROW_UNAVAILABLE",
  "replan-required": "ASSISTANT_PROPOSAL_CHANGED", "schema-mismatch": "ASSISTANT_PROPOSAL_CHANGED", "patch-fingerprint-mismatch": "ASSISTANT_PROPOSAL_CHANGED",
  "envelope-fingerprint-mismatch": "ASSISTANT_PROPOSAL_CHANGED", "command-divergent": "ASSISTANT_PROPOSAL_CHANGED", "write-id-reused": "ASSISTANT_PROPOSAL_CHANGED",
  "authority-unavailable": "ASSISTANT_ROW_STORAGE_UNAVAILABLE", DATABASE_WRITER_UNAVAILABLE: "DATABASE_WRITER_UNAVAILABLE",
  "directory-integrity": "ASSISTANT_ROW_STORAGE_UNAVAILABLE", "lock-unavailable": "ASSISTANT_ROW_STORAGE_UNAVAILABLE",
  "not-editable": "ASSISTANT_PROPOSAL_REFUSED", "invalid-value": "ASSISTANT_PROPOSAL_REFUSED", "cross-field-invalid": "ASSISTANT_PROPOSAL_REFUSED",
  "document-too-large": "ASSISTANT_PROPOSAL_REFUSED", "active-version-blockers": "ASSISTANT_PROPOSAL_REFUSED", "bulk-child-errored": "ASSISTANT_PROPOSAL_REFUSED",
};
export type SkippedStart = Readonly<{ match: ProposalDuplicate; entry: StartEntry; subject: string; matches: readonly ProposalDuplicate[] }>;
class DuplicateRow extends Error {
  constructor(readonly skipped: SkippedStart) { super("assistant-proposal-duplicate"); }
}

type RowOptions = Pick<AssistantProposalSnapshot, "dryRun" | "options">;
type StartOperation = Exclude<AssistantProposalRow["operation"], { kind: "run-action" }>;

function startEntry(row: AssistantProposalRow, operation: Extract<StartOperation, { kind: "workflow-start" }>): StartEntry {
  return { submission: operation.submission, ...(operation.attachmentId === undefined ? {} : { attachmentId: operation.attachmentId }),
    ...(row.display.kind === "file" ? { fileName: row.display.fileName,
      ...(row.subtitle === undefined ? {} : { subtitle: row.subtitle }) } : {}) };
}

function startSource(ports: AssistantTypedProposalPorts, snapshot: RowOptions, row: AssistantProposalRow, operation: StartOperation) {
  let descriptor: AnyWorkflowDescriptor, entry: StartEntry;
  if (operation.kind === "workflow-start") {
    descriptor = startable(ports, operation.workflowId, snapshot.dryRun);
    entry = startEntry(row, operation);
  }
  else {
    const run = requireTrustRun(ports.runs, operation.runId);
    if (run.version !== operation.expectedVersion) refuse("ASSISTANT_READ_STALE");
    const source = rerunSource(ports, run);
    if (!same(source.rerun.steps, operation.selectedStepKeys)) refuse("ASSISTANT_PROPOSAL_CHANGED");
    descriptor = startable(ports, source.workflowId, snapshot.dryRun);
    entry = { ...source, sourceRun: run };
  }
  const roster = operation.kind === "workflow-start" && PDF_START_WORKFLOWS.has(descriptor.id) ? ports.pdfRoster?.(descriptor) : undefined;
  if (descriptor.workbookReference !== undefined && roster === undefined) refuse("ASSISTANT_PROPOSAL_CHANGED");
  const guarded = guardsStart(descriptor, snapshot.dryRun);
  const subject = guarded ? proposalSubject(descriptor, entry.sourceRun?.input.parsed.value ?? entry.submission) : undefined;
  return { descriptor, entry, roster, subject };
}

function duplicateCheck(ports: AssistantTypedProposalPorts, operation: StartOperation, source: ReturnType<typeof startSource>,
  bindingInfo: { fresh: Awaited<ReturnType<typeof planOne>>; commandId: string }) {
  const { descriptor, entry, roster, subject } = source;
  const { fresh, commandId } = bindingInfo;
  const { planned } = fresh;
  return (applying?: true) => {
    if (roster !== undefined && !same(roster, ports.pdfRoster?.(descriptor) ?? null)) refuse("ASSISTANT_PROPOSAL_CHANGED");
    const current = subject === undefined ? [] : proposalDuplicates(ports.guard, descriptor, new Set([subject]),
      applying ? { commandId, startPlanId: planned.startPlanId } : undefined).get(subject) ?? [];
    const binding = startBinding(fresh.reviewed, current.map(duplicateReview));
    if (binding === operation.reviewed) return;
    const admitted = operation.admittedDuplicates ?? (fresh.reviewed === operation.reviewed ? [] : undefined);
    const duplicate = admitted === undefined ? undefined : unreviewedDuplicate(current, admitted);
    if (subject !== undefined && duplicate !== undefined)
      throw new DuplicateRow({ match: duplicate, entry, subject, matches: current });
    refuse("ASSISTANT_PROPOSAL_CHANGED");
  };
}

async function rowCommand(ports: AssistantTypedProposalPorts, snapshot: RowOptions, row: AssistantProposalRow, signal: AbortSignal):
  Promise<{ command: CommandRequest; check?: (applying?: true) => void; subjectKey?: string }> {
  const identity = { commandId: randomUUID(), requestedAt: ports.clock.now().toISOString(), requestedBy: ports.actorId, source: "assistant" as const };
  const { operation } = row;
  if (operation.kind === "run-action") return runActionCommand(identity, operation, requireTrustRun(ports.runs, operation.runId), ports.saveDecision);
  if (snapshot.options === null) refuse();
  const source = startSource(ports, snapshot, row, operation);
  const { descriptor, entry, roster, subject } = source;
  try {
    const fresh = await planOne(ports, { descriptor, entry, dryRun: snapshot.dryRun, options: snapshot.options, signal, roster });
    const { planned } = fresh;
    const validate = duplicateCheck(ports, operation, source, { fresh, commandId: identity.commandId });
    return { check: validate, subjectKey: subject === undefined ? undefined : canonicalJsonStringify([descriptor.id, subject]),
      command: StartCommandRequestSchema.parse({ ...identity, family: "start", type: "start-run",
      target: { workflowId: planned.workflowId, startPlanId: planned.startPlanId, expectedVersion: planned.expectedVersion }, payload: planned.fingerprints }) };
  } catch (error) {
    if (error instanceof ActiveStartRefusal && subject !== undefined) {
      const duplicate = activeProposalConflict(ports.guard, descriptor, subject, error.conflict);
      if (duplicate !== undefined) throw new DuplicateRow({ match: duplicate, entry, subject, matches: [duplicate] });
    }
    throw error;
  }
}
export const attribution = (ports: AssistantTypedProposalPorts, turn: AssistantAcceptedTurn, snapshot: AssistantProposalSnapshot, row: AssistantProposalRow) => AssistantCommandAttributionSchema.parse({ kind: "assistant",
  requestedBy: ports.actorId, profileId: turn.profileId, conversationId: turn.conversationId, acceptedMessageId: turn.messageId,
  binding: { kind: "proposal", proposalId: snapshot.id, rowId: row.id } });
const refusalCode = (error: unknown) => ErrorCatalogCodeSchema.safeParse(error instanceof AssistantToolRefusal || error instanceof AssistantAuthorizationError ? error.code : undefined).data
  ?? "ASSISTANT_PROPOSAL_REFUSED";

export function createRowCustody(ports: AssistantTypedProposalPorts, hasQueuedFiles: (conversationId: string) => boolean) {
  const active = new Map<string, Readonly<{ command: CommandRequest; check: () => void }>>();
  const activeSubjects = new Set<string>();
  return { ports, active, activeSubjects, hasQueuedFiles };
}
type Custody = ReturnType<typeof createRowCustody>;
type RowRequest = {
  turn: AssistantAcceptedTurn;
  snapshot: AssistantProposalSnapshot;
  row: AssistantProposalRow;
  check: () => void;
  signal: AbortSignal;
  options?: RowOptions;
};

function settleResult(request: RowRequest, result: CommandResult, submission: {
  ports: AssistantTypedProposalPorts; commandId: string; duplicate?: SkippedStart;
}) {
  const { snapshot, row } = request;
  const { ports, commandId, duplicate } = submission;
  if (duplicate !== undefined && result.state === "rejected" && result.code === "policy-refused" && result.commandId === commandId) {
    ports.store.settleRow(snapshot.id, row.id, { state: "refused", code: "ASSISTANT_PROPOSAL_REFUSED", commandId });
    return duplicate;
  }
  const runIds = result.state !== "applied" ? [] : row.operation.kind === "run-action" ? [row.operation.runId]
    : result.affectedTargets.flatMap(target => target.family === "run" ? [target.runId] : []);
  if (result.state === "applied" && runIds.length === 1) ports.store.settleRow(snapshot.id, row.id, { state: "applied", commandId, runIds });
  else if (result.state === "rejected" || result.state === "conflict" || result.state === "confirmation-required") {
    const code = result.state === "conflict" ? "ASSISTANT_READ_STALE" : result.state === "rejected" ? ROW_REJECTION[result.code] : "ASSISTANT_PROPOSAL_REFUSED";
    ports.store.settleRow(snapshot.id, row.id, { state: "refused", code, commandId });
  } else ports.store.settleRow(snapshot.id, row.id, { state: "unknown", commandId });
}

function effectCheck(check: () => void, command: CommandRequest, checkDuplicates: ((applying?: true) => void) | undefined, skipped: (value: SkippedStart) => void) {
  return () => {
    check();
    try { checkDuplicates?.(true); }
    catch (error) {
      if (!(error instanceof DuplicateRow)) throw error;
      skipped(error.skipped);
      rejectCommandRequest(command, "policy-refused", ERROR_CATALOG.ASSISTANT_PROPOSAL_REFUSED.text);
    }
  };
}

async function submitRow(ports: AssistantTypedProposalPorts, command: CommandRequest, owner: ReturnType<typeof attribution>) {
  try {
    return await ports.submit(command, owner);
  } catch (error) {
    if (command.family !== "start") throw error;
    const record = ports.readStart?.(command.commandId);
    if (record?.state !== "recorded" || record.result.commandId !== command.commandId || !same(record.request, command)) throw error;
    return record.result;
  }
}

export async function runRow(custody: Custody, request: RowRequest) {
  const { ports, active, activeSubjects } = custody;
  const { turn, snapshot, row, check, signal, options = snapshot } = request;
  let command: CommandRequest;
  let subjectKey: string | undefined;
  let checkDuplicates: ((applying?: true) => void) | undefined;
  try {
    check();
    const current = await rowCommand(ports, options, row, signal);
    ({ command, check: checkDuplicates, subjectKey } = current);
    check();
    checkDuplicates?.();
    if (subjectKey !== undefined && activeSubjects.has(subjectKey)) refuse();
  } catch (error) {
    ports.store.settleRow(snapshot.id, row.id, { state: "refused", code: refusalCode(error), commandId: null });
    return error instanceof DuplicateRow ? error.skipped : undefined;
  }
  const { commandId } = command;
  let duplicate: SkippedStart | undefined;
  let result: CommandResult;
  try {
    if (custody.hasQueuedFiles(turn.conversationId)) return "files-changed" as const;
    if (!ports.store.claimRow(snapshot.id, row.id, commandId)) return;
    if (subjectKey !== undefined) activeSubjects.add(subjectKey);
    active.set(commandId, { command, check: effectCheck(check, command, checkDuplicates, value => { duplicate = value; }) });
    try { result = await submitRow(ports, command, attribution(ports, turn, snapshot, row)); }
    catch {
      ports.store.settleRow(snapshot.id, row.id, { state: "unknown", commandId });
      return;
    }
  } finally {
    active.delete(commandId);
    if (subjectKey !== undefined) activeSubjects.delete(subjectKey);
  }
  return settleResult(request, result, { ports, commandId, duplicate });
}
