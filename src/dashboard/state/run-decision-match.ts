import type { FailureDetailWire, ParkedWriteDetailWire, RunDetailWire, RunWorkbookWritesWire } from "../../models/dashboard/run-detail.js";
import type { DashboardCommandRequest } from "../../rules/commands/commands.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { batchMemberRetryAction, batchMemberRetrySourceMatches, childRetrySourceMatches, failedLaunchSourceMatches,
  composeCommandRequest, type CommandAction, type CommandContext, type IdentityGatePayload } from "../app/commands/command-dispatch.js";
import type { LogSelection } from "../surfaces/run-detail/logs/log-selection-model.js";
import { workbookReferenceChoiceId, workbookReferenceMatchesReplay, workbookWriteMatchesReplay,
  type WorkbookReferenceChoice, type WorkbookWrite } from "../surfaces/run-detail/logs/workbook-write-model.js";
import type { CorrectionLaunches, RunCommandAttempt } from "./run-command-model.js";
import { sameHeldOccurrence, type RunLogSnapshot } from "./run-log-adapter.js";

type FamilyRequest<Family extends DashboardCommandRequest["family"]> = Extract<DashboardCommandRequest, { family: Family }>;

export interface RunDecisionFacts {
  readonly row: LogSelection["row"];
  readonly detail: RunDetailWire | undefined;
  readonly workflowAvailable: boolean;
  readonly batchRetry: CommandAction | undefined;
  readonly gate: Extract<IdentityGatePayload, { state: "available" }> | undefined;
  readonly parked: ParkedWriteDetailWire | undefined;
  readonly failure: FailureDetailWire | undefined;
  readonly workbook: RunWorkbookWritesWire | undefined;
  readonly corrections: CorrectionLaunches | undefined;
}

type SectionFacts = { -readonly [Name in "gate" | "parked" | "failure" | "workbook"]: RunDecisionFacts[Name] };

function sectionFacts(sections: RunLogSnapshot["sections"]): SectionFacts {
  const facts: SectionFacts = { gate: undefined, parked: undefined, failure: undefined, workbook: undefined };
  for (const section of sections) {
    if (section.section === "identity-gate" && section.payload.state === "available") facts.gate ??= section.payload;
    if (section.section === "parked-write") facts.parked ??= section.payload;
    if (section.section === "failure" && section.payload.state === "available") facts.failure ??= section.payload.value;
    if (section.section === "workbook-writes") facts.workbook ??= section.payload;
  }
  return facts;
}

export function runDecisionFacts(input: Readonly<{ row: LogSelection["row"]; snapshot: RunLogSnapshot | undefined; loaded: boolean; corrections: CorrectionLaunches | undefined }>): RunDecisionFacts {
  const { row, snapshot, corrections } = input;
  const detail = snapshot?.detail;
  return { row, detail, corrections, batchRetry: batchMemberRetryAction(row),
    workflowAvailable: row.workflowUnavailable !== true && detail?.header.workflowUnavailable !== true,
    ...sectionFacts(input.loaded ? snapshot?.sections ?? [] : []) };
}

function composesTo({ row }: RunDecisionFacts, envelope: DashboardCommandRequest, action: CommandAction, context: Partial<CommandContext>): boolean {
  const composed = composeCommandRequest(action, { runId: row.runId, expectedVersion: row.rowRevision }, {
    ...context, actorId: envelope.requestedBy, source: "run-detail", commandId: envelope.commandId, requestedAt: envelope.requestedAt });
  return composed.state === "ready" && canonicalJsonStringify(composed.request) === canonicalJsonStringify(envelope);
}

function matchesGate({ row, detail, gate }: RunDecisionFacts, envelope: FamilyRequest<"gate">): boolean {
  const open = detail?.gate;
  if (open?.state !== "open" || row.rowRevision.valueOf() !== envelope.target.expectedVersion.valueOf()) return false;
  if (envelope.type === "answer-gate-arm") {
    return open.decision?.options.some(({ send }) => send.via === "gate-arm" && send.gateNodeId === envelope.target.gateId.valueOf()
      && send.expectedVersion === envelope.target.expectedVersion.valueOf() && send.arm === envelope.payload.arm) === true;
  }
  return gate !== undefined && open.nodeId?.valueOf() === envelope.target.gateId.valueOf() && gate.value.expectedVersion === envelope.target.expectedVersion;
}

function matchesRetry(facts: RunDecisionFacts, envelope: FamilyRequest<"run">): boolean {
  const { row, detail, batchRetry, failure } = facts;
  if (detail?.childRetry?.kind === "command") return composesTo(facts, envelope, detail.childRetry, { childRetry: detail.childRetry });
  const current = envelope.target.runId === row.runId && envelope.target.expectedVersion.valueOf() === row.rowRevision.valueOf();
  if (row.parent !== null) return current && row.actions.some(action => action.kind === "command" && action.command === "retry" && action.expectedVersion === row.rowRevision);
  if (row.failedLaunch) return failedLaunchSourceMatches(row, envelope.target) && row.actions.some(action =>
    action.kind === "command" && action.key === "retry-launch" && composesTo(facts, envelope, action, { retryRow: row }));
  if (batchRetry !== undefined) return current;
  return current && failure?.recovery !== undefined && failure.recovery.expectedVersion === row.rowRevision;
}

type WorkbookResolution = WorkbookWrite["resolution"] | WorkbookReferenceChoice["resolution"];

const resolvesTarget = ({ target }: FamilyRequest<"run">) => ({ resolution }: Readonly<{ resolution: WorkbookResolution }>): boolean =>
  resolution.state === "available" && canonicalJsonStringify(resolution.target) === canonicalJsonStringify(target);

function matchesResolved(facts: RunDecisionFacts, envelope: FamilyRequest<"run">, resolution: WorkbookResolution | undefined, context: Partial<CommandContext>): boolean {
  return resolution?.state === "available" && resolution.action.kind === "command" && composesTo(facts, envelope, resolution.action, context);
}

function matchesReferenceRow(facts: RunDecisionFacts, envelope: Extract<DashboardCommandRequest, { type: "resolve-workbook-reference-row" }>): boolean {
  const choice = facts.workbook?.referenceChoices?.find(resolvesTarget(envelope));
  return matchesResolved(facts, envelope, choice?.resolution, { workbookReferenceChoice: choice, workbookReferenceAnswer: envelope.payload });
}

function matchesWorkbookRow(facts: RunDecisionFacts, envelope: Extract<DashboardCommandRequest, { type: "resolve-workbook-row" }>): boolean {
  const operation = facts.workbook?.operations.find(resolvesTarget(envelope));
  return matchesResolved(facts, envelope, operation?.resolution, { workbookWrite: operation, workbookAnswer: envelope.payload });
}

function matchesParkedWrite(facts: RunDecisionFacts, envelope: DashboardCommandRequest): boolean {
  const { parked } = facts;
  const answered = envelope.type === "answer-parked-write";
  const command = answered ? "recheck-write" : envelope.type;
  const saved = answered ? true : undefined;
  const descriptor = parked?.actions.find(action => action.kind === "command" && action.command === command && action.confirmsSaved === saved);
  return descriptor?.kind === "command" && composesTo(facts, envelope, descriptor, { parkedWrite: parked,
    ...(envelope.type === "recheck-write" || envelope.type === "answer-parked-write" ? { transactionId: envelope.payload.transactionId } : {}) });
}

function matchesRun(facts: RunDecisionFacts, envelope: FamilyRequest<"run">): boolean {
  switch (envelope.type) {
    case "retry": return matchesRetry(facts, envelope);
    case "resolve-workbook-reference-row": return matchesReferenceRow(facts, envelope);
    case "resolve-workbook-row": return matchesWorkbookRow(facts, envelope);
    case "answer-parked-write":
    case "recheck-write":
    case "resolve-write-absent":
    case "fail-read-back": return matchesParkedWrite(facts, envelope);
    default: return false;
  }
}

function matchesResolution({ row, failure }: RunDecisionFacts, envelope: FamilyRequest<"failure-resolution">): boolean {
  return failure?.resolution !== undefined && envelope.target.runId === row.runId && envelope.target.failureId === failure.failureId
    && envelope.target.expectedVersion === failure.resolution.capture.resolution.version
    && failure.decision?.options.some(({ send }) => send.via === "command" && send.family === envelope.family && send.type === envelope.type) === true;
}

function matchesCorrection({ row, failure, corrections }: RunDecisionFacts, envelope: FamilyRequest<"start">): boolean {
  const prepared = corrections?.get(row.runId);
  if (prepared === undefined || prepared.sourceVersion !== row.rowRevision) return false;
  const source = failure?.recovery === undefined ? undefined : failure.failureId;
  return prepared.source === source && canonicalJsonStringify(prepared.envelope) === canonicalJsonStringify(envelope);
}

export function matchesDecision(facts: RunDecisionFacts, envelope: DashboardCommandRequest): boolean {
  if (!facts.workflowAvailable) return false;
  switch (envelope.family) {
    case "gate": return matchesGate(facts, envelope);
    case "run": return matchesRun(facts, envelope);
    case "failure-resolution": return matchesResolution(facts, envelope);
    case "start": return matchesCorrection(facts, envelope);
    case "worker-browser": return envelope.type === "check-parked-write" && matchesParkedWrite(facts, envelope);
    default: return false;
  }
}

function gateEntryId({ detail, gate }: RunDecisionFacts, envelope: FamilyRequest<"gate">): string | undefined {
  if (envelope.type !== "answer-gate-arm") return gate?.value.gateRef;
  const open = detail?.gate;
  return open?.state === "open" && open.nodeId?.valueOf() === envelope.target.gateId.valueOf() ? open.gateId : undefined;
}

function runEntryId({ detail, batchRetry, failure, workbook }: RunDecisionFacts, envelope: FamilyRequest<"run">): string | undefined {
  if ("writeIntentId" in envelope.target) return envelope.target.writeIntentId;
  if (envelope.type === "retry") return detail?.childRetry === undefined && batchRetry === undefined ? failure?.failureId : undefined;
  const choice = workbook?.referenceChoices?.find(resolvesTarget(envelope));
  return choice === undefined ? workbook?.operations.find(resolvesTarget(envelope))?.native.eventId : workbookReferenceChoiceId(choice);
}

export function decisionEntryId(facts: RunDecisionFacts, envelope: DashboardCommandRequest): string | undefined {
  switch (envelope.family) {
    case "gate": return gateEntryId(facts, envelope);
    case "run": return runEntryId(facts, envelope);
    case "failure-resolution": return envelope.target.failureId;
    case "worker-browser": return envelope.type === "check-parked-write" ? envelope.target.writeIntentId : undefined;
    case "start": return facts.corrections?.get(facts.row.runId)?.source;
    default: return undefined;
  }
}

function replaysHeldWrite({ detail, parked, workbook }: RunDecisionFacts, envelope: DashboardCommandRequest): boolean {
  return sameHeldOccurrence(envelope, parked)
    || workbook?.operations.some(operation => workbookWriteMatchesReplay(operation, envelope)) === true
    || detail !== undefined && workbook?.referenceChoices?.some(choice => workbookReferenceMatchesReplay(choice, envelope, detail)) === true;
}

export function replayMatches(facts: RunDecisionFacts, envelope: DashboardCommandRequest): boolean {
  if (envelope.family === "gate" || matchesDecision(facts, envelope) || replaysHeldWrite(facts, envelope)) return true;
  if (envelope.family !== "run" || envelope.type !== "retry" || facts.detail === undefined) return false;
  return childRetrySourceMatches(facts.detail, envelope.target)
    || facts.detail.rowRevision === facts.row.rowRevision && (batchMemberRetrySourceMatches(facts.row, envelope.target)
      || failedLaunchSourceMatches(facts.row, envelope.target));
}

function settledStillShows(facts: RunDecisionFacts, envelope: DashboardCommandRequest): boolean {
  const { row, detail, parked } = facts;
  if (envelope.family === "run" && envelope.type !== "resolve-workbook-reference-row" && parked === undefined
    && row.rowRevision > envelope.target.expectedVersion) return true;
  if (envelope.family === "gate" && detail?.gate.state === "resolved" && detail.gate.nodeId?.valueOf() === envelope.target.gateId.valueOf()) return true;
  return replaysHeldWrite(facts, envelope);
}

export function commandApplies(facts: RunDecisionFacts, { state, envelope }: RunCommandAttempt): boolean {
  return state === "pending" || state === "uncertain" || matchesDecision(facts, envelope) || state === "settled" && settledStillShows(facts, envelope);
}

export function commandBlocksDecision(facts: RunDecisionFacts, { state, envelope }: RunCommandAttempt): boolean {
  return state !== "refused" && (state !== "settled" || matchesDecision(facts, envelope));
}
