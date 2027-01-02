import { inquiryCheck } from "../inquiry-check.js";
import { isQueueMember } from "../../../../models/dashboard/queue-parent.js";
import { DAMAGED_ENDING, QueueSurfaceWireSchema, TERMINAL_QUEUE_STATUSES, UNAVAILABLE_WORKFLOW_ID, type QueueSurfaceWire } from "../../../../models/dashboard/projection.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { referenceComparisonForGate } from "../../../../models/processing/workbooks/reference-fields.js";
import { operatorFailureLabel } from "../../../../models/failures/failure-labels.js";
import { runClaim, type RunRecord } from "../../../../models/run/record.js";
import { projectFailureForOperator } from "../../../../models/trust/failure.js";
import { retainedRunProtectedBindings } from "../../../../models/write-safety/protected-input.js";
import { PositiveIntSchema } from "../../../../rules/identity/ids.js";
import { interruptTransition, pendingInterruptOf } from "../../../../rules/runs/run-interrupt.js";
import { panelKindOf } from "../../../../rules/runs/run-status.js";
import { descriptorRuntimeNodes, workflowDryRunSupport, type AnyWorkflowDescriptor } from "../../../../workflow-kit/workflow.js";
import { queueRowActions } from "../queue-row-actions.js";
import { PROTECTED_DISPLAY_NAME_REASON, privateRunTitle, serveRunProjection, type ServedRunProjection } from "../served-run-projection.js";
import { stepInterruptOf } from "../worker-cards.js";
import {
  damageCardLine, projectQueueFacts, projectResultOutcome, projectResultSubtitle, receiptWarningVerdict, warningSummary, type WarningVerdict,
} from "./projection-row-evidence.js";
import { projectQueuePipeline } from "./projection-row-pipeline.js";
import { notStarting } from "./projection-row-startup.js";
import { queueReview, type QueueRowRead } from "./projection-row-reads.js";
import type { QueueProjectionReadDeps } from "./projection-types.js";
import { RunReplayResultError } from "../run-state-presentation.js";

type RowAuthority = Pick<QueueProjectionReadDeps["authority"], "aggregateMemberRetryAvailable" | "batchMemberRetryAvailable" | "resumeAwaitsRetriedMembers"
  | "delegationWait" | "earlierSave" | "getFailure" | "getRunBatch" | "listCheckpoints" | "listGateResults" | "readReplayEvent" | "readRunResult" | "listWorkerSlots" | "recordMembers"
  | "needsSaveAnswer" | "startedByAssistant" | "workerMembers" | "workerStartupPending" | "queuedCheckControl" | "damageMessage" | "writeInFlight" | "writeUnresolved">;

type QueueRowInput = Readonly<{
  run: RunRecord;
  children: readonly RunRecord[];
  read: QueueRowRead;
  deps: Pick<QueueProjectionReadDeps, "descriptors" | "queueCapabilities"> & Readonly<{ authority: RowAuthority }>;
  fold?: true;
  waitView?: "timeline";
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

function liveMessage({ run }: QueueRowInput, { displayStatus: status, failure }: PreparedRow): QueueSurfaceWire["liveMessage"] {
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
function parentWire({ read, run, waitView }: QueueRowInput, resolve: QueueRowInput["deps"]["descriptors"]["resolve"]): QueueSurfaceWire["parent"] {
  const fact = read.parentFact(run);
  if (fact === null) return null;
  const parent = read.readRun(fact.runId), link = read.runLink(parent, waitView);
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

function checkControl({ run, deps: { authority } }: QueueRowInput) {
  if (run.lifecycle.state !== "queued" || run.envelope.startAt === undefined || !authority.writeUnresolved?.(run.envelope.runId)) return undefined;
  return authority.queuedCheckControl?.(run) ?? "held";
}

function rowStatus(input: QueueRowInput) {
  const { run, read, deps } = input;
  const delegationWait = deps.authority.delegationWait?.(run.envelope.runId, input.waitView);
  const operatorWait = read.operatorWait(run);
  const sourceStatus = read.status(run, delegationWait, operatorWait);
  const damageMessage = run.lifecycle.state === "queued" ? deps.authority.damageMessage?.(run) : undefined;
  const damaged = damageMessage !== undefined;
  const status = damaged ? "blocked" : sourceStatus;
  const consumedHandoff = status === "running" && delegationWait?.consumedHandoff === true;
  const displayStatus = consumedHandoff ? "queued" : status;
  return { delegationWait, consumedHandoff, operatorWait, sourceStatus, damaged, damageMessage, status, displayStatus };
}

function prepareRow(input: QueueRowInput) {
  const { run, children, read, deps } = input;
  const queued = run.envelope;
  const state = read.presentation(run);
  read.rememberRun(run);
  for (const child of children) read.rememberRun(child);
  const facts = rowStatus(input);
  const { damaged, status } = facts;
  const receipt = read.receipt(run, status);
  const descriptor = deps.descriptors.resolve(queued.workflow);
  const warningVerdict = receiptWarningVerdict(status, receipt, descriptor === undefined);
  const review = queueReview(read.reviewAvailable(queued.runId), () => deps.authority.recordMembers?.(run, children));
  const members = children.filter(member => isQueueMember({ parent: read.parentFact(member), status: read.status(member) }));
  const operation = queued.shape === "operation" || members.length > 0 || review.recordMembers !== undefined;
  const memberChildIds = members.map(member => member.envelope.runId);
  const failedTerminalMembers = members.filter(member => member.lifecycle.state === "terminal" && member.lifecycle.outcome === "failed");
  const terminalMembers = members.filter(member => member.lifecycle.state === "terminal");
  const displayName = displayNameOf(run);
  const resumeAwaitsRetries = resumeWaitsForRetries(input);
  const check = checkControl(input);
  const queuedCheck = facts.damageMessage !== DAMAGED_ENDING && (damaged || check === "held" || check === "resume");
  const pauseControl = damaged || check === "held" || review.recordsUnavailable
    ? { state: "unavailable" as const, expectedVersion: run.version } : pauseControlOf(run, descriptor, resumeAwaitsRetries);
  const claim = runClaim(run);
  const interrupt = claim === undefined ? undefined : stepInterruptOf(run, deps.authority.writeInFlight?.(queued.runId) === true);
  return { state, ...facts, queuedCheck, receipt, descriptor, warningVerdict, ...review, members,
    operation, memberChildIds, failedTerminalMembers, terminalMembers, displayName, pauseControl, resumeAwaitsRetries, claim, interrupt,
    ...failureFacts(input), unresolvedWrite: endedWithUnresolvedWrite(input), notStarting: notStarting(deps.authority, queued.workflow, status) };
}

type PreparedRow = ReturnType<typeof prepareRow>;

function rowIdentity(input: QueueRowInput, { descriptor, state }: PreparedRow) {
  const { run, read, deps, fold } = input;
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
    parent: parentWire(input, resolve),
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

function rowExecution(input: QueueRowInput, { pauseControl, interrupt, operation, displayStatus }: PreparedRow) {
  const { run, children, read, waitView } = input;
  return {
    dryRun: run.envelope.dryRun,
    ...(run.pause === undefined ? {} : { pause: run.pause }),
    pauseControl,
    ...(interrupt === undefined ? {} : { interrupt }),
    priority: run.envelope.priority,
    runNumber: run.runNumber === undefined ? { state: "absent", reason: "workflow ordinal was not recorded at enqueue" } : { state: "present", value: run.runNumber },
    session: session(input, operation),
    linkedRuns: children.filter(child => read.parentFact(child)?.visibility === "linked").map(child => read.runLink(child, waitView)),
    startedAt: run.envelope.enqueuedAt,
    updatedAt: run.updatedAt,
    endedAt: endedAt(run, displayStatus),
    gateOpenedAt: gateOpenedAt(run, displayStatus),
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
  if (row.damageMessage !== undefined) return { state: "present", value: row.damageMessage };
  if (row.interrupt?.step === "finish-write") return { state: "present", value: "Finishing the save first" };
  if (row.resumeAwaitsRetries) return { state: "present", value: ERROR_CATALOG.RUN_RESUME_AWAITS_RETRIED_MEMBERS.text };
  if (row.pauseControl.state === "pause-pending") return { state: "present", value: "Restarts this step on Resume" };
  if (row.pauseControl.state === "paused") return { state: "present", value: "Pause recorded. Resume to continue." };
  return liveMessage(input, row);
}

function cardLine({ lifecycle, envelope }: RunRecord, row: PreparedRow): string | undefined {
  if (partialRetention(row)) return "Partial";
  const { failure, pauseControl, unresolvedWrite } = row;
  if (lifecycle.state === "terminal" && lifecycle.outcome === "cancelled" && unresolvedWrite) return "Save unclear";
  if (pauseControl.state === "paused") return undefined;
  if (envelope.workflow === "oath-upload" && lifecycle.state === "parked-write") return "Check the ticket and PDF in ServiceNow";
  if (envelope.workflow === "oath-upload" && failure?.code === "RUN_READ_BACK_FAILED") return "File the ServiceNow inquiry by hand";
  if (lifecycle.state === "parked-write") return "Confirm the save";
  if (lifecycle.state === "parked-gate") {
    return GATE_CARD_LINES.get(lifecycle.gateId) ?? (referenceComparisonForGate(lifecycle.gateId) === undefined ? "Answer in Logs" : "Review the spreadsheet differences");
  }
  if (lifecycle.state !== "terminal" || lifecycle.outcome !== "failed") return undefined;
  return (failure === undefined ? undefined : operatorFailureLabel(failure.code)) ?? "Open Logs for the cause";
}

function rowChecklist({ run, deps }: QueueRowInput, { state, delegationWait, consumedHandoff, warningVerdict }: PreparedRow) {
  const warnings = warningSummary(warningVerdict);
  try {
    const wait = consumedHandoff ? null : delegationWait;
    return { warnings, pipeline: projectQueuePipeline({ run, state, wait, descriptors: deps.descriptors, authority: deps.authority }) };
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

function partialRetention(row: PreparedRow) {
  if (row.status !== "blocked" || row.delegationWait?.nodeId !== "check-people" || row.descriptor === undefined) return false;
  const node = descriptorRuntimeNodes(row.descriptor).find(entry => entry.id === row.delegationWait?.nodeId);
  return node?.kind === "child-run" && row.terminalMembers.some(member => member.envelope.workflow === node.target.id
    && member.envelope.parent?.edgeId === node.edgeId && member.lifecycle.state === "terminal" && member.lifecycle.outcome === "done");
}

function readyChildren({ status, delegationWait }: PreparedRow) {
  return status === "running" && delegationWait?.childrenReady === true ? { childrenReady: true } : {};
}

function rowPresentation(input: QueueRowInput, row: PreparedRow) {
  const { run, read } = input;
  const { descriptor, receipt, displayName, status, operatorWait, reviewAvailable } = row;
  const filingException = status === "done" && row.recordMembers?.members.some(member => member.kind === "record" && member.filing !== undefined
    && ["failed", "retry-queued", "retrying", "review", "verification", "damaged", "cancelled"].includes(member.filing.state));
  const check = inquiryCheck(run, receipt?.value, () => input.deps.authority.readRunResult?.(run.envelope.runId));
  const line = damageCardLine(row.damageMessage) ?? check?.label ?? (row.recordsUnavailable ? "Could not load records" : cardLine(run, row));
  return {
    title: read.title(run, receipt),
    displayName,
    subtitle: rowSubtitle(run, row),
    outcome: filingException ? { label: "Done with a filing exception", tone: "warning" } : projectResultOutcome(run, receipt, descriptor?.outcomeProjection),
    facts: projectQueueFacts({ run, descriptor, stored: row.state.queueFacts, lookup: id => read.findRun(id) }),
    status: row.displayStatus,
    operatorWait,
    ...(row.notStarting === undefined ? {} : { notStarting: row.notStarting }),
    ...cancellationFields(input, row),
    liveMessage: rowMessage(input, row),
    ...(line === undefined ? {} : { cardLine: line }),
    ...rowChecklist(input, row),
    ...readyChildren(row),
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

function actionsOf(input: QueueRowInput, { descriptor, pauseControl, claim, status, memberChildIds, retryBlocked, damaged, queuedCheck, recordMembers, unresolvedWrite }: PreparedRow) {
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
    damaged, queuedCheck, recordMembers,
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
    actions: row.recordsUnavailable ? [] : actionsOf(input, row),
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
