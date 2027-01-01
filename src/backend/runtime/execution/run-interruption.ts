import { flushSettlementDiagnostics } from "./settlement-diagnostics.js";
import { WorkerLogChannelError } from "../../storage/events/log-mutations.js";
import { isOwnerLost, lifecycleCommandId, requireLifecycleApplied, RunLifecycleRefusedError } from "../../runs/lifecycle/run-record-service.js";
import { RunAbandonedError, RunCancellationRequestedError, RunControlAbortError, RunExecutionOutcomeSchema, RunPauseRequestedError, RunTerminalAdmissionLostError, type RunExecutionOutcome } from "./run-execution-outcome.js";
import { confirmedOwnerLoss, type ExecutionBase } from "./run-claim-control.js";

function controlSettlement(base: ExecutionBase) {
  const { deps, finishTaskStep } = base;
  const settleControl = async <Result>(settle: () => Result, outcome: "cancelled" | "failed" = "cancelled"): Promise<Result> => {
    const result = deps.authority.withAuthorityTransaction === undefined ? settle() : deps.authority.withAuthorityTransaction(() => {
      finishTaskStep(outcome);
      return settle();
    });
    await flushSettlementDiagnostics(deps.flushDiagnostics, deps.log);
    return result;
  };
  return settleControl;
}

function controlFailure(base: ExecutionBase, error: unknown) {
  const { input, getRun, requireOriginalClaim, checkPause, checkCancellation, taskStepPending } = base;
  let failure = error;
  if ((input.signal.aborted || taskStepPending()) && (failure instanceof RunAbandonedError || failure instanceof WorkerLogChannelError)
    && !(failure instanceof RunPauseRequestedError || failure instanceof RunCancellationRequestedError)) {
    try {
      const current = getRun(); requireOriginalClaim(current); checkCancellation(); checkPause(current);
      if (input.signal.reason instanceof RunControlAbortError) throw new RunPauseRequestedError("resumed");
    } catch (control) { failure = control; }
  }
  return failure;
}

async function acknowledgePause(base: ExecutionBase, failure: RunTerminalAdmissionLostError | RunPauseRequestedError, settleControl: ReturnType<typeof controlSettlement>) {
  const { deps, claim, runId, getRun, requireOriginalClaim, checkCancellation } = base;
  if (failure instanceof RunTerminalAdmissionLostError) {
    const current = getRun();
    requireOriginalClaim(current);
    checkCancellation(current);
    if (current.version <= failure.admissionVersion) return;
  }
  const released = await settleControl(() => {
    const current = getRun();
    requireOriginalClaim(current);
    checkCancellation(current);
    return requireLifecycleApplied(deps.lifecycle.acknowledgePause({
      commandId: lifecycleCommandId("executor-pause", { runId, generation: claim.claimGeneration, ...(current.pause === undefined ? {} : { commandId: current.pause.commandId }) }),
      runId, claim,
    }));
  });
  const unpausedReason = failure instanceof RunPauseRequestedError ? "resumed" : "requeued";
  return { state: "handled" as const, outcome: RunExecutionOutcomeSchema.parse({ state: "abandoned", runId, reason: released.pause === undefined ? unpausedReason : "paused" }) };
}

type InterruptionControl = {
  settle: ReturnType<typeof controlSettlement>;
  holdWrite: (() => Promise<RunExecutionOutcome> | undefined) | undefined;
};
async function settleCancellation(base: ExecutionBase, control: InterruptionControl) {
  const { deps, claim, descriptor, runId, instant, getRun } = base;
  const parked = control.holdWrite?.();
  if (parked !== undefined) return { state: "handled" as const, outcome: await parked };
  await control.settle(() => requireLifecycleApplied(deps.lifecycle.terminalize({
    kind: "cancelled", commandId: lifecycleCommandId("cancel", { runId, generation: claim.claimGeneration }),
    runId, expectedVersion: getRun().version, claim, endedAt: instant(),
  }, descriptor)));
}

async function cancelOrAbandon(base: ExecutionBase, failure: unknown, error: unknown,
  control: InterruptionControl,
): Promise<{ state: "handled"; outcome: RunExecutionOutcome } | { state: "unhandled"; failure: unknown }> {
  const { input, runId, checkCancellation, taskStepPending } = base;
  const abandoned = (reason: string) => ({ state: "handled" as const, outcome: RunExecutionOutcomeSchema.parse({ state: "abandoned", runId, reason }) });
  if (failure instanceof RunLifecycleRefusedError && !confirmedOwnerLoss(failure)) {
    try { checkCancellation(); } catch (cancellation) { failure = cancellation; }
  }
  if (failure instanceof RunCancellationRequestedError) {
    try {
      const cancellation = await settleCancellation(base, control);
      if (cancellation !== undefined) return cancellation;
    } catch (cancellation) { failure = cancellation; }
  }
  if (isOwnerLost(failure)) return abandoned(failure.message);
  if (failure instanceof RunAbandonedError) {
    if (failure === error && input.signal.aborted && taskStepPending()
      && !(failure instanceof RunPauseRequestedError || failure instanceof RunCancellationRequestedError)) {
      await control.settle(() => undefined, control.holdWrite ? "failed" : "cancelled");
    }
    return abandoned(failure.message);
  }
  return { state: "unhandled", failure };
}

export async function handleInterruption(base: ExecutionBase, error: unknown, holdWrite?: () => Promise<RunExecutionOutcome> | undefined):
  Promise<{ state: "handled"; outcome: RunExecutionOutcome } | { state: "unhandled"; failure: unknown }> {
  const { runId } = base;
  const settleControl = controlSettlement(base);
  const abandoned = (reason: string) => ({ state: "handled" as const, outcome: RunExecutionOutcomeSchema.parse({ state: "abandoned", runId, reason }) });
  if (confirmedOwnerLoss(error)) return abandoned(error.message);
  let failure = controlFailure(base, error);
  if (failure instanceof RunTerminalAdmissionLostError || failure instanceof RunPauseRequestedError) {
    try {
      const paused = await acknowledgePause(base, failure, settleControl);
      if (paused !== undefined) return paused;
    } catch (pauseFailure) { failure = pauseFailure; }
  }
  return cancelOrAbandon(base, failure, error, { settle: settleControl, holdWrite });
}
