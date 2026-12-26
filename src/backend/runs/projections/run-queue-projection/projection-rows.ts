import { isQueueMember } from "../../../../models/dashboard/queue-parent.js";
import { DAMAGED_ENDING, QUEUE_NOT_STARTING_NO_WORKER,
  QueueSurfaceWireSchema, TERMINAL_QUEUE_STATUSES, UNAVAILABLE_WORKFLOW_ID, type QueueSurfaceWire } from "../../../../models/dashboard/projection.js";
import { ERROR_CATALOG, operatorFailureSentence } from "../../../../models/failures/error-catalog.js";
import { referenceComparisonForGate } from "../../../../models/processing/workbooks/reference-fields.js";
import { operatorFailureLabel } from "../../../../models/failures/failure-labels.js";
import { runClaim, type RunRecord } from "../../../../models/run/record.js";
import type { WorkerSlotRecord } from "../../../../models/run/worker-slot.js";
import { projectFailureForOperator } from "../../../../models/trust/failure.js";
import { retainedRunProtectedBindings } from "../../../../models/write-safety/protected-input.js";
import { PositiveIntSchema } from "../../../../rules/identity/ids.js";
import { interruptTransition, pendingInterruptOf } from "../../../../rules/runs/run-interrupt.js";
import { panelKindOf } from "../../../../rules/runs/run-status.js";
import { workflowDryRunSupport, type AnyWorkflowDescriptor } from "../../../../workflow-kit/workflow.js";
import type { WorkerMemberView } from "../../../runtime/workers/worker-pool.js";
import { queueRowActions } from "../queue-row-actions.js";
import { PROTECTED_DISPLAY_NAME_REASON, privateRunTitle, serveRunProjection, type ServedRunProjection } from "../served-run-projection.js";
import { stepInterruptOf } from "../worker-cards.js";
import {
  projectQueueFacts, projectResultOutcome, projectResultSubtitle, receiptWarningVerdict, warningSummary, type WarningVerdict,
} from "./projection-row-evidence.js";
import { projectQueuePipeline } from "./projection-row-pipeline.js";
import type { QueueRowRead } from "./projection-row-reads.js";
import type { QueueProjectionReadDeps } from "./projection-types.js";
import { RunReplayResultError } from "../run-state-presentation.js";

type RowAuthority = Pick<QueueProjectionReadDeps["authority"], "aggregateMemberRetryAvailable" | "batchMemberRetryAvailable" | "resumeAwaitsRetriedMembers"
  | "delegationWait" | "earlierSave" | "getFailure" | "getRunBatch" | "listCheckpoints" | "listGateResults" | "readReplayEvent" | "readRunResult" | "listWorkerSlots" | "recordMembers"
  | "needsSaveAnswer" | "startedByAssistant" | "workerMembers" | "workerStartupPending" | "unreadableEnding" | "writeInFlight" | "writeUnresolved">;

type QueueRowInput = Readonly<{
  run: RunRecord;
  children: readonly RunRecord[];
  read: QueueRowRead;
  deps: Pick<QueueProjectionReadDeps, "descriptors" | "queueCapabilities"> & Readonly<{ authority: RowAuthority }>;
  fold?: true;
}>;
type RowStatus = QueueSurfaceWire["status"];
const MEMBER_PREVIEW_LIMIT = 3;
const GATE_CARD_LINES: ReadonlyMap<string, string> = new Map([
  ["approve-records", "Approve the records"],
  ["hire-review", "Review the hire"],
  ["identity-approval", "Approve or reject the match"],
  ["roster-choice", "Pick the roster row"],
  ["worksheet-row-choice", "Pick the rows"],
  ["document-row-choice", "Pick the rows"],
]);

function descriptorIsReadOnly(descriptor: AnyWorkflowDescriptor | undefined): boolean {
  if (descriptor === undefined) return false;
  const support = workflowDryRunSupport(descriptor);
  return support.state === "unsupported" && support.reason === "no-transaction-node";
}

function endedAt(run: RunRecord, status: RowStatus): QueueSurfaceWire["endedAt"] {
  return TERMINAL_QUEUE_STATUSES.has(status) && run.lifecycle.state === "terminal"
    ? { state: "present", value: run.lifecycle.endedAt }
    : { state: "absent", reason: `run is ${status} and has not ended` };
}

function gateOpenedAt(run: RunRecord, status: RowStatus): QueueSurfaceWire["gateOpenedAt"] {
  if (status !== "awaiting-approval") return { state: "absent", reason: `run is ${status} and is not waiting on a gate` };
  if (run.lifecycle.state === "parked-gate") return { state: "present", value: run.lifecycle.parkedAt };
  return { state: "absent", reason: "run reads awaiting-approval but no parked-gate lifecycle dates the gate" };
}

function liveMessage({ run }: QueueRowInput, { status, failure }: PreparedRow): QueueSurfaceWire["liveMessage"] {
  const { lifecycle } = run;
  if (lifecycle.state !== "terminal" || lifecycle.outcome !== "failed") {
    if (status === "failed") {
      return { state: "absent", reason: "the run span reports a failure authority has not settled, so no failure record exists to mirror" };
    }
    return TERMINAL_QUEUE_STATUSES.has(status)
      ? { state: "absent", reason: `run settled ${status}; only a failed run carries an error sentence` }
      : { state: "absent", reason: `run is ${status}; no producer authors a live progress sentence on this wire` };
  }
  const { failureId } = lifecycle;
  if (failureId === undefined) return { state: "absent", reason: "run settled failed without a structured failure record" };
  if (failure === undefined) {
    return { state: "absent", reason: `run settled failed against failure ${failureId}, which authority does not hold` };
  }
  return { state: "present", value: projectFailureForOperator(failure, retainedRunProtectedBindings(run).length > 0).summary };
}

function missingLiveWorker(
  authority: Pick<RowAuthority, "workerStartupPending">, workflowId: string,
  active: readonly WorkerSlotRecord[], viewOf: (workerId: string) => WorkerMemberView | undefined,
): QueueSurfaceWire["notStarting"] {
  if (authority.workerStartupPending?.(workflowId) === true) return undefined;
  for (const slot of active) {
    const exit = viewOf(slot.workerId)?.exit;
    if (exit?.outcome === "setup-refused" && exit.settlement === "settled") {
      return { code: exit.failureCode, summary: operatorFailureSentence(exit.failureCode) };
    }
  }
  const exited = active.some(slot => viewOf(slot.workerId)?.state === "exited");
  return exited ? QUEUE_NOT_STARTING_NO_WORKER : undefined;
}

function notStarting(input: QueueRowInput, status: RowStatus): QueueSurfaceWire["notStarting"] {
  if (status !== "queued") return undefined;
  const { run, deps: { authority } } = input;
  const workflowId = run.envelope.workflow;
  const slots = authority.listWorkerSlots?.();
  const views = authority.workerMembers?.();
  if (slots === undefined || views === undefined) return undefined;
  const active = slots.filter(slot => slot.workflow === workflowId && slot.retiredAt === null);
  const viewOf = (workerId: string) => views.find(view => view.member.workerId === workerId);
  const live = active.filter(slot => {
    const view = viewOf(slot.workerId);
    return view !== undefined && view.state !== "exited";
  });
  if (live.length === 0) return missingLiveWorker(authority, workflowId, active, viewOf);
  const ordered = [...live].sort((left, right) => left.workerId < right.workerId ? -1 : left.workerId > right.workerId ? 1 : 0);
  const refusals = ordered.flatMap(slot => {
    const refusal = viewOf(slot.workerId)?.activity?.refusal;
    return refusal === undefined ? [] : [refusal];
  });
  if (refusals.length !== ordered.length) return undefined;
  const refusal = refusals[0];
  if (refusal === undefined) return undefined;
  return { code: refusal.code, summary: refusal.summary ?? operatorFailureSentence(refusal.code) };
}

function session({ run, deps }: QueueRowInput, operation: boolean): QueueSurfaceWire["session"] {
  if (run.sessionId === undefined) return { state: "absent", reason: "no session grouping was recorded for this run or its retry source" };
  const batch = deps.authority.getRunBatch(run.sessionId);
  if (batch === undefined || batch.workflow !== run.envelope.workflow) throw new Error(`workflow batch ${run.sessionId} is missing or belongs to another workflow`);
  const capabilities = deps.queueCapabilities?.(run.envelope.workflow);
  const sessionScoped = capabilities?.sessionItemScope === true && run.envelope.parent === undefined;
  return { state: "present", sessionId: batch.sessionId, itemScope: sessionScoped ? "session" : "workflow",
    origin: batch.origin,
    presentation: { layout: sessionScoped && capabilities?.groupedBatchLayout === true && !operation && batch.groupInQueue ? "batch" : "items",
      groupInQueue: batch.groupInQueue, version: PositiveIntSchema.parse(batch.version), startedAt: batch.startedAt } };
}
function parentWire(read: QueueRowRead, run: RunRecord, resolve: QueueRowInput["deps"]["descriptors"]["resolve"]): QueueSurfaceWire["parent"] {
  const fact = read.parentFact(run);
  if (fact === null) return null;
  const parent = read.readRun(fact.runId), link = read.runLink(parent);
  const root = run.envelope.parent?.edgeId === "onbase-filing" ? parent.envelope.parent?.runId : undefined;
  return { ...link, ...fact, title: privateRunTitle(parent, resolve, id => read.findRun(id)) ?? read.title(parent, read.receipt(parent, link.status)),
    ...(root === undefined ? {} : { filing: { rootWorkflowId: read.readRun(root).envelope.workflow } }) };
}

function memberPreview(read: QueueRowRead, members: readonly RunRecord[]): { state: "present"; value: string } | { state: "absent"; reason: string } {
  if (members.length === 0) return { state: "absent", reason: "this group has fanned out to no members yet" };
  const shown = members.slice(0, MEMBER_PREVIEW_LIMIT).map(member => read.title(member, read.receipt(member, read.status(member))));
  const remaining = members.length - shown.length;
  return { state: "present", value: remaining > 0 ? `${shown.join(", ")} +${String(remaining)} more` : shown.join(", ") };
}

function displayNameOf(run: RunRecord): QueueSurfaceWire["displayName"] {
  return run.displayName === undefined
    ? { state: "absent", reason: "the operator has not renamed this run" }
    : retainedRunProtectedBindings(run).length > 0
      ? { state: "absent", reason: PROTECTED_DISPLAY_NAME_REASON }
      : { state: "present", value: run.displayName };
}

function pauseControlOf(run: RunRecord, descriptor: AnyWorkflowDescriptor | undefined, resumeAwaitsRetries: boolean): NonNullable<QueueSurfaceWire["pauseControl"]> {
  const pending = pendingInterruptOf(run);
  const pauseUnavailable = interruptTransition(run, { kind: "pause" }).state === "refused";
  const command = pending === "none" ? "pause" as const : resumeAwaitsRetries ? undefined : "resume" as const;
  return { expectedVersion: run.version,
    state: pauseUnavailable ? "unavailable" : pending === "pause-requested" ? "pause-pending" : pending === "paused" ? "paused" : "running",
    ...(descriptor === undefined || pauseUnavailable || command === undefined ? {} : { command }) };
}

function blocksRetry(code: string | undefined) {
  return code === "EARLIER_RUN_DELETED" || code === "EARLIER_HIRE_UNREADABLE" || code === "EARLIER_SAVE_UNREADABLE";
}

function failureFacts({ run, read, deps }: QueueRowInput) {
  const { lifecycle } = run;
  const failure = lifecycle.state === "terminal" && lifecycle.outcome === "failed" && lifecycle.failureId !== undefined
    ? deps.authority.getFailure(lifecycle.failureId) : undefined;
  const earlier = failure?.earlierWriteIntentId === undefined ? undefined : deps.authority.earlierSave?.(failure);
  if (earlier?.runId !== undefined) read.earlierSaveRuns.set(run.envelope.runId, earlier.runId);
  return { failure, retryBlocked: earlier?.blocksRetry === true || blocksRetry(failure?.code) };
}

function resumeWaitsForRetries({ run, deps }: QueueRowInput): boolean {
  const pending = pendingInterruptOf(run);
  return (pending === "paused" || pending === "pause-requested") && deps.authority.resumeAwaitsRetriedMembers?.(run.envelope.runId) === true;
}

function prepareRow(input: QueueRowInput) {
  const { run, children, read, deps } = input;
  const queued = run.envelope;
  const state = read.presentation(run);
  read.rememberRun(run);
  for (const child of children) read.rememberRun(child);
  const delegationWait = deps.authority.delegationWait?.(queued.runId);
  const operatorWait = read.operatorWait(run);
  const sourceStatus = read.status(run, delegationWait, operatorWait);
  const damaged = run.lifecycle.state === "queued" && deps.authority.unreadableEnding?.(run) === true;
  const status = damaged ? "blocked" : sourceStatus;
  const receipt = read.receipt(run, status);
  const descriptor = deps.descriptors.resolve(queued.workflow);
  const warningVerdict = receiptWarningVerdict(status, receipt, descriptor === undefined);
  const reviewAvailable = read.reviewAvailable(queued.runId);
  const recordMembers = deps.authority.recordMembers?.(run, children);
  const members = children.filter(member => isQueueMember({ parent: read.parentFact(member), status: read.status(member) }));
  const operation = queued.shape === "operation" || members.length > 0 || recordMembers !== undefined;
  const memberChildIds = members.map(member => member.envelope.runId);
  const failedTerminalMembers = members.filter(member => member.lifecycle.state === "terminal" && member.lifecycle.outcome === "failed");
  const terminalMembers = members.filter(member => member.lifecycle.state === "terminal");
  const displayName = displayNameOf(run);
  const resumeAwaitsRetries = resumeWaitsForRetries(input);
  const pauseControl = damaged ? { state: "unavailable" as const, expectedVersion: run.version } : pauseControlOf(run, descriptor, resumeAwaitsRetries);
  const claim = runClaim(run);
  const interrupt = claim === undefined ? undefined : stepInterruptOf(run, deps.authority.writeInFlight?.(queued.runId) === true);
  return { state, delegationWait, operatorWait, sourceStatus, damaged, status, receipt, descriptor, warningVerdict, reviewAvailable, recordMembers, members,
    operation, memberChildIds, failedTerminalMembers, terminalMembers, displayName, pauseControl, resumeAwaitsRetries, claim, interrupt,
    ...failureFacts(input), unresolvedWrite: endedWithUnresolvedWrite(input), notStarting: notStarting(input, status) };
}

type PreparedRow = ReturnType<typeof prepareRow>;

function rowIdentity({ run, read, deps, fold }: QueueRowInput, { descriptor, state }: PreparedRow) {
  const queued = run.envelope;
  const { admission } = state;
  const resolve = (id: string) => deps.descriptors.resolve(id);
  const logTitle = privateRunTitle(run, resolve, id => read.findRun(id));
  return {
    runId: queued.runId,
    itemId: queued.itemId,
    ...(descriptor === undefined ? { workflowId: UNAVAILABLE_WORKFLOW_ID, workflowUnavailable: true } : { workflowId: queued.workflow }),
    traceId: queued.traceId,
    attempt: queued.attempt,
    parent: parentWire(read, run, resolve),
    ...(logTitle === undefined ? {} : { logTitle }),
    ...(admission === undefined ? {} : { actorId: admission.actorId }),
    ...(deps.authority.startedByAssistant?.(queued.runId, fold === true ? "fold" : "served") !== true ? {} : { startedBy: { kind: "assistant" as const, readOnly: queued.dryRun || descriptorIsReadOnly(descriptor) } }),
    appVersion: run.appVersion === undefined ? { state: "absent", reason: "app build was not recorded at enqueue" } : { state: "present", value: run.appVersion },
    descriptorVersion: queued.descriptorVersion,
    descriptorHash: queued.contractFingerprint,
    configFingerprint: queued.configFingerprint,
    resolvedInstances: Object.entries(queued.resolvedInstance).map(([system, instance]) => ({ system, instance })),
  };
}

function rowExecution(input: QueueRowInput, { pauseControl, interrupt, operation, status }: PreparedRow) {
  const { run, children, read } = input;
  return {
    dryRun: run.envelope.dryRun,
    ...(run.pause === undefined ? {} : { pause: run.pause }),
    pauseControl,
    ...(interrupt === undefined ? {} : { interrupt }),
    priority: run.envelope.priority,
    runNumber: run.runNumber === undefined ? { state: "absent", reason: "workflow ordinal was not recorded at enqueue" } : { state: "present", value: run.runNumber },
    session: session(input, operation),
    linkedRuns: children.filter(child => read.parentFact(child)?.visibility === "linked").map(child => read.runLink(child)),
    startedAt: run.envelope.enqueuedAt,
    updatedAt: run.updatedAt,
    endedAt: endedAt(run, status),
    gateOpenedAt: gateOpenedAt(run, status),
  };
}

function cancelledBy(run: RunRecord): NonNullable<QueueSurfaceWire["cancelledBy"]> {
  const summary = run.lifecycle.state === "terminal" ? run.lifecycle.errorSummary : undefined;
  if (summary?.startsWith("RUN_SIGN_IN_HOLD_CANCELLED:") === true) return "sign-in-hold";
  return summary?.startsWith("RUN_LOGOUT_CANCELLED:") === true ? "logout" : summary?.startsWith("RUN_STALE_QUEUE_CANCELLED:") === true ? "stale-queue" : "operator";
}

function rowSubtitle(run: RunRecord, { state: { admission }, descriptor, receipt }: PreparedRow): QueueSurfaceWire["subtitle"] {
  if (descriptor?.subtitleProjection !== undefined) return projectResultSubtitle(run, descriptor, receipt, descriptor.subtitleProjection.fieldPath);
  return descriptor === undefined || admission?.subtitle == null || (run.input.parsed.protectedBindings === undefined
    && run.input.parsed.value !== null && typeof run.input.parsed.value === "object" && Object.hasOwn(run.input.parsed.value, "timekeeperName"))
    ? { state: "absent", reason: "the start plan proposed no subtitle" }
    : { state: "present", value: admission.subtitle };
}

function rowMessage(input: QueueRowInput, row: PreparedRow): QueueSurfaceWire["liveMessage"] {
  if (row.damaged) return { state: "present", value: DAMAGED_ENDING };
  if (row.interrupt?.step === "finish-write") return { state: "present", value: "Finishing the save first" };
  if (row.resumeAwaitsRetries) return { state: "present", value: ERROR_CATALOG.RUN_RESUME_AWAITS_RETRIED_MEMBERS.text };
  if (row.pauseControl.state === "pause-pending") return { state: "present", value: "Restarts this step on Resume" };
  if (row.pauseControl.state === "paused") return { state: "present", value: "Pause recorded. Resume to continue." };
  return liveMessage(input, row);
}

function cardLine({ lifecycle }: RunRecord, { failure, pauseControl, unresolvedWrite }: PreparedRow): string | undefined {
  if (lifecycle.state === "terminal" && lifecycle.outcome === "cancelled" && unresolvedWrite) return "Save unclear";
  if (pauseControl.state === "paused") return undefined;
  if (lifecycle.state === "parked-write") return "Confirm the save";
  if (lifecycle.state === "parked-gate") {
    return GATE_CARD_LINES.get(lifecycle.gateId) ?? (referenceComparisonForGate(lifecycle.gateId) === undefined ? "Answer in Logs" : "Review the spreadsheet differences");
  }
  if (lifecycle.state !== "terminal" || lifecycle.outcome !== "failed") return undefined;
  return (failure === undefined ? undefined : operatorFailureLabel(failure.code)) ?? "Open Logs for the cause";
}

function rowChecklist({ run, deps }: QueueRowInput, { state, delegationWait, warningVerdict }: PreparedRow) {
  const warnings = warningSummary(warningVerdict);
  try {
    return { warnings, pipeline: projectQueuePipeline({ run, state, wait: delegationWait, descriptors: deps.descriptors, authority: deps.authority }) };
  } catch (error) {
    if (!(error instanceof RunReplayResultError)) throw error;
    return {
      pipeline: [],
      warnings: { state: "present" as const, count: warnings.state === "present" ? warnings.count + 1 : 1,
        first: warnings.state === "present" ? warnings.first : "Checklist replay evidence is invalid" },
    };
  }
}

function cancellationFields({ run, deps }: QueueRowInput, row: PreparedRow) {
  if (row.status !== "cancelled") return {};
  const needsAnswer = row.descriptor !== undefined && row.unresolvedWrite && deps.authority.needsSaveAnswer?.(run);
  return { cancelledBy: cancelledBy(run), ...(needsAnswer ? { needsSaveAnswer: true } : {}) };
}

function rowPresentation(input: QueueRowInput, row: PreparedRow) {
  const { run, read } = input;
  const { descriptor, receipt, displayName, status, operatorWait, reviewAvailable } = row;
  const filingException = status === "done" && row.recordMembers?.members.some(member => member.kind === "record" && member.filing !== undefined
    && ["failed", "retry-queued", "retrying", "review", "verification", "damaged", "cancelled"].includes(member.filing.state));
  const line = row.damaged ? DAMAGED_ENDING : cardLine(run, row);
  return {
    title: read.title(run, receipt),
    displayName,
    subtitle: rowSubtitle(run, row),
    outcome: filingException ? { label: "Done with a filing exception", tone: "warning" } : projectResultOutcome(run, receipt, descriptor?.outcomeProjection),
    facts: projectQueueFacts({ run, descriptor, stored: row.state.queueFacts, lookup: id => read.findRun(id) }),
    status,
    operatorWait,
    ...(row.notStarting === undefined ? {} : { notStarting: row.notStarting }),
    ...cancellationFields(input, row),
    liveMessage: rowMessage(input, row),
    ...(line === undefined ? {} : { cardLine: line }),
    ...rowChecklist(input, row),
    panelKind: panelKindOf(run.envelope.shape, reviewAvailable),
    availableSections: ["logs",
      ...(reviewAvailable ? ["review"] : []),
      "context-data", "context-attempts",
      ...(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed" ? ["failure"] : []),
    ],
  };
}

function endedWithUnresolvedWrite({ run, deps }: QueueRowInput): boolean {
  return run.lifecycle.state === "terminal" && run.lifecycle.outcome !== "done"
    && deps.authority.writeUnresolved?.(run.envelope.runId) === true;
}

function hasWriteInFlight({ run, deps }: QueueRowInput): boolean {
  return run.lifecycle.state === "terminal" && deps.authority.writeInFlight?.(run.envelope.runId) === true;
}

function aggregateRetry({ run, deps }: QueueRowInput, blocked: boolean): boolean {
  return !blocked && run.envelope.parent?.edgeId !== "onbase-filing" && deps.authority.aggregateMemberRetryAvailable?.(run) === true;
}

function actionsOf(input: QueueRowInput, { descriptor, pauseControl, claim, status, memberChildIds, retryBlocked, damaged, recordMembers, unresolvedWrite }: PreparedRow) {
  const { run, deps } = input;
  return queueRowActions(descriptor === undefined
    ? { enabled: claim === undefined ? ["rename", "delete", "cancel"] : ["rename", "delete"] }
    : descriptor.actions, {
    pauseControl,
    interrupted: run.lifecycle.state === "terminal" && run.lifecycle.outcome === "interrupted",
    status,
    cancelled: run.lifecycle.state === "terminal" && run.lifecycle.outcome === "cancelled",
    rowRevision: run.version,
    dryRun: run.envelope.dryRun,
    isChild: run.envelope.parent !== undefined,
    damaged, recordMembers,
    parkedWrite: run.lifecycle.state === "parked-write",
    unresolvedWrite,
    writeInFlight: hasWriteInFlight(input),
    memberCount: run.envelope.shape === "operation" ? memberChildIds.length : 0,
    isMember: run.envelope.shape === "operation-member",
    named: run.displayName !== undefined,
    hasReviewPanel: descriptor?.capabilities?.review ?? false,
    batchMemberRetryAvailable: !retryBlocked && deps.authority.batchMemberRetryAvailable?.(run) === true,
    aggregateMemberRetryAvailable: aggregateRetry(input, retryBlocked),
  });
}

export function projectQueueRow(input: QueueRowInput): Readonly<{
  surface: ServedRunProjection<QueueSurfaceWire>;
  sourceStatus: RowStatus;
  warningVerdict: WarningVerdict;
}> {
  const { run, read } = input;
  const row = prepareRow(input);
  const base = {
    ...rowIdentity(input, row),
    ...rowExecution(input, row), ...rowPresentation(input, row),
    actions: actionsOf(input, row),
    rowRevision: run.version,
  };
  const shape = run.envelope.shape;
  const value = row.operation ? {
    ...base,
    surfaceKind: "operation", ...(row.descriptor?.presentation?.keepGroup ? { keepGroup: true } : {}),
    memberRunIds: row.memberChildIds,
    ...(row.recordMembers === undefined ? {} : { recordMembers: row.recordMembers }),
    memberRollup: { total: row.memberChildIds.length, terminal: row.terminalMembers.length, failed: row.failedTerminalMembers.length },
    memberPreview: memberPreview(read, row.members),
  } : { ...base, surfaceKind: shape === "operation-member" ? "single" : shape };
  return {
    sourceStatus: row.sourceStatus,
    warningVerdict: row.warningVerdict,
    surface: serveRunProjection(QueueSurfaceWireSchema, value, run, id => read.findRun(id)),
  };
}
