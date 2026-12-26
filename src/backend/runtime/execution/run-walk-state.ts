import { deliverSettlementDiagnostic } from "./settlement-diagnostics.js";
import { isUnreadableSave } from "./run-execution-write.js";
import { isStoredRecordIntegrityFailure } from "../../storage/sqlite/authority-errors.js";
import { AuthenticatedRunContinuation } from "../../storage/sqlite/run-continuation-delegation.js";
import { timelineCheckpointReference } from "../../../models/events/timeline.js";
import { localDatePart } from "../../../rules/time/clock.js";
import { runtimeNodeLabel } from "../../../workflow-kit/workflow.js";
import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import { withBrowserActionNotes } from "../../systems/browser-shared/action-notes.js";
import { TaskIdSchema } from "../../../rules/identity/ids.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { TerminalNotRunReason } from "../../../models/run/result.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { buildNodeFailureRecord, type FailureEvidenceCause } from "./run-failure.js";
import { taskSpanPath } from "../../logs/span-emitter.js";
import { isOwnerLost, lifecycleCommandId, RunLifecycleRefusedError } from "../../runs/lifecycle/run-record-service.js";
import type { RunExecutionContext, RunExecutionState } from "./run-execution-contract.js";
import { RunAbandonedError, type RunExecutionOutcome } from "./run-execution-outcome.js";
import type { RunExecutionPlan } from "./run-execution-plan.js";
import { createTaskExecution } from "./task-attempts.js";

function branchState(context: RunExecutionContext, state: RunExecutionState) {
  const { deps, descriptor, envelope, runId, getRun } = context;
  const { dryRunSteps, previewOnly } = state;
  const markUnavailable = (node: RuntimeFlowNode): void => {
    previewOnly.add(String(node.id));
    dryRunSteps.set(String(node.id), { nodeId: node.id, state: "unavailable", reason: "requires-unsubmitted-output" });
    const notes = deps.taskNotes;
    if (notes === undefined) return;
    const run = getRun();
    deliverSettlementDiagnostic(() => notes.emitRunLog({ workflow: descriptor.id,
      address: { runId, attempt: envelope.attempt, traceId: envelope.traceId, spanPath: `${envelope.traceId}/${node.id}` },
      level: "warn", message: "Dry run: this stage is unavailable because it requires an unsubmitted result.",
    }, run), deps.log);
  };
  const branchExcluded = new Set<string>();

  const excludedByBranch = (node: RuntimeFlowNode): boolean => {
    if (branchExcluded.has(String(node.id))) return true;
    for (const dependency of node.dependsOn) {
      if (branchExcluded.has(String(dependency))) {
        branchExcluded.add(String(node.id));
        return true;
      }
    }
    return false;
  };
  return { markUnavailable, branchExcluded, excludedByBranch };
}

function failureWrites({ deps, getRun }: RunExecutionContext, error: unknown) {
  return deps.authority.withAuthorityTransaction?.(repositories => {
    const envelope = getRun().envelope;
    const continuation = AuthenticatedRunContinuation.authenticate(repositories, envelope);
    try {
      return continuation.writeRunIds().flatMap(id => repositories.writeIntents.listByRun(id));
    } catch (failure) {
      if (envelope.continuation !== undefined && isUnreadableSave(error) && isStoredRecordIntegrityFailure(failure)) return "unknown" as const;
      throw failure;
    }
  }) ?? [];
}

function failureHandling(context: RunExecutionContext) {
  const { deps, clock, envelope, runId, instant, getRun, input, pauseAtBoundary, runSpanIdentity, drainBrowserActions, terminalizeAsFailure } = context;
  const failNode = (
    node: RuntimeFlowNode,
    taskId: string | undefined,
    error: unknown,
    secondaryCauses: readonly FailureEvidenceCause[] = [],
  ): Promise<RunExecutionOutcome> => terminalizeAsFailure(buildNodeFailureRecord({
    run: getRun(),
    failureId: deps.ids.uuid(),
    nodeId: node.id,
    ...(taskId === undefined ? {} : { taskId: TaskIdSchema.parse(taskId) }),
    error,
    secondaryCauses,
    occurredAt: instant(),
    writes: failureWrites(context, error),
  }));

  const abortReason = (fallback: string): RunAbandonedError => new RunAbandonedError(
    input.signal.reason instanceof Error ? input.signal.reason.message : fallback,
  );

  const interruptBeforeFence = (nodeId: string): void => {
    if (input.signal.aborted) throw abortReason(`run ${runId} was aborted during ${nodeId}`);
    pauseAtBoundary();
  };

  const runTransactionOperation = async <T>(node: Extract<RuntimeFlowNode, { kind: "transaction" }>, operation: () => Promise<T>): Promise<T> => {
    const screenshotSpanPath = `${envelope.traceId}/${node.id}/${envelope.dryRun ? "prepare" : "commit"}`;
    let lost: RunLifecycleRefusedError | undefined;
    try {
      return await withBrowserActionNotes(clock, async () => {
        try { return await operation(); } catch (error) { if (isOwnerLost(error)) lost = error; throw error; }
      }, (actions) => { if (lost === undefined) drainBrowserActions(runSpanIdentity.spanPath, actions.filter(action => action.kind !== "screenshot")); },
      action => { if (action.kind === "screenshot") drainBrowserActions(screenshotSpanPath, [action], node.commit.uses.id); });
    } catch (error) { throw lost ?? error; }
  };
  return { failNode, abortReason, interruptBeforeFence, runTransactionOperation };
}

function stepRecording(context: RunExecutionContext, state: RunExecutionState) {
  const { deps, claim, descriptor, envelope, runId, instant, recordSteps, finishWithRecord, runSpanIdentity, emit } = context;
  const { skippedReasons, dryRunSteps } = state;
  const recordCheckpointReplay = (nodeId: string, record: RunCheckpointRecord): void => {
    const now = deps.clock.now();
    deliverSettlementDiagnostic(() => deps.authority.authority.timelineEvents.append({ schemaVersion: 1,
      eventId: lifecycleCommandId("timeline-checkpoint-replayed", { runId, nodeId: nodeId, claimGeneration: claim.claimGeneration }),
      workflow: descriptor.id, scope: { kind: "run", runId }, occurredAt: now.toISOString(),
      recordedAt: now.toISOString(), retentionDate: localDatePart(now), source: { kind: "native" },
      payload: { kind: "checkpoint-replayed", runId, workflow: descriptor.id, attempt: envelope.attempt,
        claimGeneration: claim.claimGeneration, checkpoint: timelineCheckpointReference(record) },
    }), deps.log);
  };

  const CONDITION_SKIP = { outcome: "skipped", notRunReason: "condition-false" } as const;
  const settleStep = (node: RuntimeFlowNode, end: Readonly<{ outcome: "done" }>
    | { outcome: "skipped"; notRunReason: TerminalNotRunReason },
    spanPath = taskSpanPath(envelope.traceId, node.id, 1, claim.claimGeneration),
    { name = runtimeNodeLabel(node), checkpoint }: { name?: string; checkpoint?: RunCheckpointRecord } = {}): void => {
    const at = instant();
    const identity = { attempt: envelope.attempt, execution: spanPath, at };
    const started = { kind: "step-started" as const, ...identity, name };
    const finished = { kind: "step-finished" as const, ...identity, outcome: end.outcome, notRunReason: "notRunReason" in end ? end.notRunReason : null };
    if (checkpoint === undefined) recordSteps(started, finished);
    else {
      if (deps.authority.withAuthorityTransaction === undefined) throw new Error("checkpoint-completion-transaction-unavailable");
      deps.authority.withAuthorityTransaction(repositories => {
        repositories.runCheckpoints.insert(checkpoint);
        recordSteps(started);
        finishWithRecord(checkpoint, () => recordSteps(finished));
      });
    }
    deliverSettlementDiagnostic(() => emit({ t: "span.started", kind: "task", ts: at,
      ...runSpanIdentity, spanPath, parentSpanPath: runSpanIdentity.spanPath, name }), deps.log);
    deliverSettlementDiagnostic(() => emit({ t: "span.ended", kind: "task", ts: at,
      ...runSpanIdentity, spanPath, parentSpanPath: runSpanIdentity.spanPath, ...end }), deps.log);
  };
  const stepFinished = (execution: string): boolean => deps.authority.authority.runStateFacts.list(runId).some(({ fact }) =>
    fact.kind === "step-finished" && fact.attempt === envelope.attempt && fact.execution === execution);
  const recordConditionSkip = (node: RuntimeFlowNode): void => {
    skippedReasons.set(String(node.id), "condition-false");
    if (envelope.dryRun) dryRunSteps.set(String(node.id), { nodeId: node.id, state: "not-run", reason: "condition-false" });
    settleStep(node, CONDITION_SKIP);
  };
  const recordBranchSkip = (node: RuntimeFlowNode): void => {
    skippedReasons.set(String(node.id), "branch-not-selected");
    if (envelope.dryRun) dryRunSteps.set(String(node.id), { nodeId: node.id, state: "not-run", reason: "branch-not-selected" });
    settleStep(node, { outcome: "skipped", notRunReason: "branch-not-selected" });
  };
  return { recordCheckpointReplay, CONDITION_SKIP, settleStep, stepFinished, recordConditionSkip, recordBranchSkip };
}

export function createWalk(context: RunExecutionContext, state: RunExecutionState, preparedPlan: RunExecutionPlan) {
  const failures = failureHandling(context);
  const tasks = createTaskExecution({ context, state, preparedPlan, failNode: failures.failNode, abortReason: failures.abortReason });
  return { context, state, preparedPlan, ...branchState(context, state), ...failures, ...tasks,
    ...stepRecording(context, state), childBatchOutputs: new Map<string, JsonValue>() };
}

export type Walk = ReturnType<typeof createWalk>;
export type Entry = NonNullable<ReturnType<RunExecutionPlan["plan"]["get"]>>;
