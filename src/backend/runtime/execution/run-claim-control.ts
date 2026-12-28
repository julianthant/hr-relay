import { createQueueFactRecorder } from "./queue-facts.js";
import { deliverSettlementDiagnostic, flushSettlementDiagnostics } from "./settlement-diagnostics.js";
import { RunClaimTokenSchema } from "../../../models/run/worker.js";
import { WorkerControlRefusal } from "../../../models/run/worker-control.js";
import { z } from "zod";
import { TaskError } from "../../../workflow-kit/errors.js";
import { descriptorRuntimeNodes } from "../../../workflow-kit/workflow.js";
import { drainBrowserActionNotes } from "../../logs/browser-action-drain.js";
import type { BrowserAction } from "../../systems/browser-shared/action-notes.js";
import type { TaskId } from "../../../rules/identity/ids.js";
import { IsoInstantSchema } from "../../../rules/identity/ids.js";
import type { NodeId } from "../../../rules/identity/ids.js";
import { RunLifecycleSchema, RunRecordSchema, runClaim, type RunLifecycle, type RunRecord } from "../../../models/run/record.js";
import { pendingInterruptOf } from "../../../rules/runs/run-interrupt.js";
import { planStepOmissions } from "../../../models/workflow/step-omission.js";
import { ExecutorSpanEventSchema, runSpanPath } from "../../logs/span-emitter.js";
import { isOwnerLost, lifecycleCommandId, ownerLostRefusal, requireLifecycleApplied, RunLifecycleRefusedError, type RunMutationOutcome } from "../../runs/lifecycle/run-record-service.js";
import type { ClaimedRunInput, RunExecutionContext, RunExecutorDependencies } from "./run-execution-contract.js";
import { RunAbandonedError, RunCancellationRequestedError, RunPauseRequestedError, RunTerminalAdmissionLostError } from "./run-execution-outcome.js";

function claimControl(base: ReturnType<typeof admit>) {
  const { deps, claim, runId, claimedAt, runs, instant } = base;
  const getRun = (): RunRecord => {
    const current = runs.get(runId);
    if (current === undefined) throw new Error(`run ${runId} disappeared from authority mid-execution`);
    return current;
  };

  const requireOriginalClaim = (current: RunRecord): void => {
    const held = runClaim(current);
    if (held === undefined || held.workerId !== claim.workerId || held.claimGeneration !== claim.claimGeneration) {
      throw new RunOriginalClaimLostError("lost original execution claim");
    }
  };

  const checkPause = (current: RunRecord): void => {
    if (pendingInterruptOf(current) === "pause-requested") {
      requireOriginalClaim(current);
      throw new RunPauseRequestedError("paused");
    }
  };

  const pauseAtBoundary = (): void => {
    checkCancellation();
    checkPause(getRun());
  };

  const workerTransition = (current: RunRecord, lifecycle: RunLifecycle): RunMutationOutcome => deps.lifecycle.workerTransition({
    commandId: lifecycleCommandId("executor-transition", { runId, generation: claim.claimGeneration, version: current.version }),
    runId, claim, lifecycle,
    ...(lifecycle.state === "parked-gate" ? { expectedVersion: current.version } : {}),
  });
  const runningLifecycle = (currentNodeId?: NodeId): RunLifecycle => RunLifecycleSchema.parse({
    state: "running",
    workerId: claim.workerId,
    claimedAt,
    heartbeatAt: instant(),
    ...(currentNodeId === undefined ? {} : { currentNodeId }),
  });
  const checkCancellation = (current = getRun()): void => {
    if (pendingInterruptOf(current) === "stop-requested") throw new RunCancellationRequestedError("cancelled");
  };
  return { ...base, getRun, requireOriginalClaim, checkPause, pauseAtBoundary, workerTransition, checkCancellation, runningLifecycle };
}

function taskSteps(base: ReturnType<typeof claimControl>, recordSteps: RunExecutionContext["recordSteps"]) {
  const { deps, instant, getRun, workerTransition, checkCancellation } = base;
  let activeTaskStep: Parameters<RunExecutionContext["transitionTo"]>[1];
  const taskStepPending = () => activeTaskStep !== undefined;
  const retainTaskStep: RunExecutionContext["retainTaskStep"] = (step) => {
    if (taskStepPending()) throw new Error("run-task-step-already-started");
    activeTaskStep = step;
  };
  const finishTaskStep = (outcome: Parameters<RunExecutionContext["finishTaskStep"]>[0], delivery: "after-commit" | "before-run-end" = "after-commit"): void => {
    const active = activeTaskStep;
    if (active === undefined) return;
    const { fact: started, deliver } = active;
    const at = instant();
    recordSteps({ kind: "step-finished", attempt: started.attempt, execution: started.execution, at, outcome, notRunReason: null });
    deps.authority.afterAuthorityCommit(() => { activeTaskStep = undefined; });
    if (deliver === undefined) return;
    const emitStepEnd = () => deliverSettlementDiagnostic(() => deliver(outcome, at), deps.log);
    if (delivery === "before-run-end") emitStepEnd();
    else deps.authority.afterAuthorityCommit(emitStepEnd);
  };

  const transitionFor = (recheck: boolean): RunExecutionContext["transitionTo"] => async (lifecycle, step) => {
    if (step !== undefined && taskStepPending()) throw new Error("run-task-step-already-started");
    const transition = () => {
      const current = getRun();
      checkCancellation(current);
      const next = requireLifecycleApplied(workerTransition(current, lifecycle));
      if (step !== undefined) {
        recordSteps(step.fact);
        deps.authority.afterAuthorityCommit(() => { activeTaskStep = step; });
      }
      return next;
    };
    const next = step === undefined && !recheck ? transition() : deps.authority.withAuthorityTransaction?.(transition);
    if (next === undefined) throw new Error("run-step-transaction-unavailable");
    await flushSettlementDiagnostics(deps.flushDiagnostics, deps.log);
    return next;
  };
  return { taskStepPending, retainTaskStep, finishTaskStep, transitionFor };
}

function diagnostics(base: ReturnType<typeof claimControl>) {
  const { deps, descriptor, envelope, runId, instant, getRun } = base;
  const runSpanIdentity = {
    runId,
    attempt: envelope.attempt,
    traceId: envelope.traceId,
    spanPath: runSpanPath(envelope.traceId),
  } as const;

  const drainBrowserActions = (spanPath: string, actions: readonly BrowserAction[], screenshotTaskId?: TaskId): void => {
    const sink = deps.taskNotes;
    const screenshotFailures: unknown[] = [];
    if (sink === undefined) {
      if (screenshotTaskId !== undefined && actions.some(action => action.kind === "screenshot")) {
        throw new TaskError(screenshotTaskId, "BROWSER_SCREENSHOT_CAPTURE_FAILED", "Screenshot action persistence is unavailable");
      }
      return;
    }
    const address = { runId, attempt: envelope.attempt, traceId: envelope.traceId, spanPath };
    drainBrowserActionNotes({ actions,
      emitAction: action => { sink.emitRunAction({
          workflow: descriptor.id,
          address,
          action,
        }, getRun()); },
      warn: () => deps.log.warn("browser action note could not be recorded"),
      onFailure: (action, error) => { if (screenshotTaskId !== undefined && action.kind === "screenshot") screenshotFailures.push(error); },
    });
    if (screenshotTaskId !== undefined && screenshotFailures.length > 0) {
      throw new TaskError(screenshotTaskId, "BROWSER_SCREENSHOT_CAPTURE_FAILED", "Screenshot action could not be persisted", {
        cause: new AggregateError(screenshotFailures, "Screenshot action persistence failed"),
      });
    }
  };

  const emit = (event: Readonly<Record<string, unknown>>): void => {
    deps.emitter.emit(ExecutorSpanEventSchema.parse({
      ts: instant(),
      workflow: descriptor.id,
      ...event,
    }));
  };
  return { runSpanIdentity, drainBrowserActions, emit };
}

export function executionBase(deps: RunExecutorDependencies, input: ClaimedRunInput) {
  const base = claimControl(admit(deps, input));
  const { runId, claim } = base;
  const { withQueueFacts, bindQueueRecords, finishWithRecord } = createQueueFactRecorder({ descriptor: base.descriptor, initial: base.initial,
    nodes: base.nodes, afterCommit: publish => deps.authority.afterAuthorityCommit(publish) });
  const recordSteps: RunExecutionContext["recordSteps"] = (...steps) => {
    const facts = steps.map(withQueueFacts);
    const repository = deps.authority.authority.runStateFacts;
    try {
      if (facts.length < 2) {
        for (const fact of facts) repository.step(runId, claim, fact);
        return;
      }
      if (deps.authority.withAuthorityTransaction === undefined) throw new Error("run-step-transaction-unavailable");
      deps.authority.withAuthorityTransaction(repositories => {
        for (const fact of facts) repositories.runStateFacts.step(runId, claim, fact);
      });
    } catch (error) { throw ownerLostRefusal(error); }
  };
  return { ...base, bindQueueRecords, finishWithRecord, recordSteps, ...taskSteps(base, recordSteps), ...diagnostics(base) };
}

class RunOriginalClaimLostError extends RunAbandonedError {
  override readonly cause = new WorkerControlRefusal("worker-execution-lost");
}

export function confirmedOwnerLoss(error: unknown): error is RunLifecycleRefusedError | RunOriginalClaimLostError {
  return error instanceof RunOriginalClaimLostError || (isOwnerLost(error) && !(error instanceof RunTerminalAdmissionLostError));
}

function admit(deps: RunExecutorDependencies, input: ClaimedRunInput) {
  const initial = RunRecordSchema.parse(input.run);
  const claim = RunClaimTokenSchema.parse(input.claim);
  const { descriptor, clock } = deps;
  const envelope = initial.envelope;
  const runId = envelope.runId;
  if (envelope.workflow !== descriptor.id
    || envelope.descriptorVersion !== descriptor.version
    || envelope.contractFingerprint !== descriptor.contractFingerprint) {
    throw new Error(
      `run ${runId} is bound to ${envelope.workflow} v${String(envelope.descriptorVersion)} `
      + `/ ${envelope.contractFingerprint}, not descriptor ${descriptor.id} `
      + `v${String(descriptor.version)} / ${descriptor.contractFingerprint}; the worker is miswired`,
    );
  }
  if (initial.lifecycle.state !== "claimed") {
    throw new Error(`run ${runId} is ${initial.lifecycle.state}; the executor starts from a fresh claim`);
  }
  const claimedAt = initial.lifecycle.claimedAt;
  z.number().int().positive().parse(deps.taskDeadlineMs);

  const nodes = descriptorRuntimeNodes(descriptor);
  const omissionPlan = planStepOmissions(
    {
      nodes: nodes.map((node) => ({ id: String(node.id), kind: node.kind, dependsOn: node.dependsOn.map(String) })),
      timeline: descriptor.timeline,
      stepOmissions: descriptor.stepOmissions,
    },
    envelope.stepOmissions ?? [],
  );
  const runs = deps.authority.authority.runs;
  const instant = () => IsoInstantSchema.parse(clock.now().toISOString());
  return { deps, input, initial, claim, descriptor, clock, envelope, runId, claimedAt, nodes, omissionPlan, runs, instant };
}

export type ExecutionBase = ReturnType<typeof executionBase>;
