import type { Clock } from "../../../rules/time/clock.js";
import type { IdFactory } from "../../../rules/identity/identifiers.js";
import type { MonotonicDeadlineScheduler } from "../scheduling/deadline-scheduler.js";
import { RunControlAbortError } from "../execution/run-execution-outcome.js";
import { WorkerLogChannelError } from "../../storage/events/log-mutations.js";
import type { RunRecord } from "../../../models/run/record.js";
import { WorkerPreflightRefusalSchema, WorkerRefusalStandingSchema, type WorkerPreflightRefusal } from "../../../models/preflight/preflight-contract.js";
import { descriptorRuntimeNodes } from "../../../workflow-kit/workflow.js";
import { reportWorkerAdmissionRefusal } from "./worker-admission-refusal.js";
import { executeClaimedRun } from "../execution/run-executor.js";
import { deliverSettlementDiagnostic } from "../execution/settlement-diagnostics.js";
import type { RunExecutionAuthority } from "../execution/run-execution-contract.js";
import { withBoundRunConfigFingerprint, type WorkerSessionManager } from "./worker-sessions.js";
import { decideIdleClaim } from "../policies/idle-claim.js";
import { WorkerPoolError } from "./worker-pool.js";
import { assertNoSignInHold } from "./worker-sign-in-hold.js";
import { lifecycleCommandId, requireLifecycleApplied, type RunMutationOutcome, type WorkerRunLifecyclePort } from "../../runs/lifecycle/run-record-service.js";
import type { WorkerLoop, WorkerLoopDependencies, WorkerRunResources } from "./worker-loop.js";

function startHeartbeat(input: Readonly<{
  lifecycle: WorkerRunLifecyclePort;
  ids: IdFactory;
  runId: string;
  claim: Readonly<{ workerId: string; claimGeneration: number }>;
  clock: Clock;
  scheduler: MonotonicDeadlineScheduler;
  intervalMs: number;
  onLost: () => void;
  onFailure: (cause: unknown) => void;
}>): Readonly<{ stop: () => void }> {
  let stopped = false;
  let handle = { cancel: (): void => undefined };
  const stop = (): void => {
    stopped = true;
    handle.cancel();
  };
  const tick = (): void => {
    if (stopped) return;
    try {
      const outcome = input.lifecycle.renewClaim({
        commandId: lifecycleCommandId("heartbeat", { runId: input.runId, claim: input.claim, nonce: input.ids.uuid() }),
        runId: input.runId,
        claim: input.claim,
      });
      if (outcome.state === "refused" && outcome.refusal.reason === "lost") {
        stopped = true;
        input.onLost();
        return;
      }
      requireLifecycleApplied(outcome);
      handle = input.scheduler.schedule(input.clock.monotonicMs() + input.intervalMs, tick);
    } catch (error) {
      stop();
      input.onFailure(error);
    }
  };
  handle = input.scheduler.schedule(input.clock.monotonicMs() + input.intervalMs, tick);
  return Object.freeze({ stop });
}

async function boundedWait(deps: WorkerLoopDependencies, ms: number, workAvailable?: AbortSignal): Promise<void> {
  const { scheduler, clock, stopSignal } = deps;
  const signal = workAvailable === undefined ? stopSignal : AbortSignal.any([stopSignal, workAvailable]);
  if (ms <= 0 || signal.aborted) return;
  await new Promise<void>((resolve) => {
    const handle = scheduler.schedule(clock.monotonicMs() + ms, () => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
    const onAbort = (): void => {
      handle.cancel();
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function monitor(worker: WorkerLoop, run: RunRecord, current: RunRecord) {
  const { deps, workerId, clock } = worker;
  const claim = {
    workerId,
    claimGeneration: run.claimGeneration,
  };

  const runController = new AbortController();
  const onStop = (): void => {
    runController.abort(deps.stopSignal.reason instanceof WorkerLogChannelError
      ? deps.stopSignal.reason : new Error(`worker ${workerId} received its stop signal mid-run`));
  };
  deps.stopSignal.addEventListener("abort", onStop, { once: true });
  let workPoll = { cancel: (): void => undefined };
  let workPolling = true;
  const observeWork = (observed?: RunRecord): void => {
    if (!workPolling) return;
    try {
      const live = observed ?? deps.authority.authority.runs.get(run.envelope.runId);
      if (live?.pause?.state === "requested" || live?.cancelRequested === true) {
        runController.abort(new RunControlAbortError());
        return;
      }
    } catch (error) { runController.abort(error); return; }
    workPoll = deps.scheduler.schedule(clock.monotonicMs() + worker.workControlPollMs, observeWork);
  };
  observeWork(current);
  const heartbeat = startHeartbeat({
    lifecycle: deps.lifecycle,
    ids: deps.ids,
    runId: run.envelope.runId,
    claim,
    clock,
    scheduler: deps.scheduler,
    intervalMs: deps.heartbeatIntervalMs,
    onLost: (): void => {
      runController.abort(new Error("claim lost during heartbeat renewal: lost"));
    },
    onFailure: (cause): void => {
      const heartbeatFailure = new Error("worker claim heartbeat renewal failed", { cause });
      worker.status.heartbeatFailure = heartbeatFailure;
      runController.abort(heartbeatFailure);
    },
  });
  return { claim, runController, stop() {
    workPolling = false;
    workPoll.cancel();
    heartbeat.stop();
    deps.stopSignal.removeEventListener("abort", onStop);
  } };
}

const PREFLIGHT_RETRY_CAP_MS = 60_000;
const WORKER_REPORT_OUTCOME_LIMIT = 32;

function readClaimedRun(authority: RunExecutionAuthority, runId: RunRecord["envelope"]["runId"]): RunRecord {
  const current = authority.authority.runs.get(runId);
  if (current === undefined) throw new WorkerPoolError("RUN_READ_UNAVAILABLE", { detail: { field: "claimed-run" } });
  return current;
}

async function claimPastSettledCancellations(claimNext: WorkerLoopDependencies["claimNext"], request: Parameters<WorkerLoopDependencies["claimNext"]>[0],
  sessions: WorkerSessionManager): Promise<RunMutationOutcome | WorkerPreflightRefusal> {
  const claimed = await claimNext(request, sessions);
  return claimed.state === "refused" && claimed.refusal.reason === "none-eligible" && claimed.refusal.cancellationSettled === true
    ? await claimPastSettledCancellations(claimNext, request, sessions) : claimed;
}

type Turn = { idleDelayMs?: number; idleWake?: AbortSignal; workAvailable?: AbortSignal };
type Activity = ReturnType<typeof refusals> & { idle: boolean; parksWhenIdle: boolean };
function refusals(loop: WorkerLoop) {
  const { deps, clock } = loop;
  let refusalStreak = 0;
  let lastRefusal: { refusal: WorkerPreflightRefusal; correlationId: string; omitted: number } | undefined;
  const finishRefusal = () => {
    if (lastRefusal !== undefined && lastRefusal.omitted > 0) {
      reportWorkerAdmissionRefusal(deps, lastRefusal.refusal, lastRefusal.correlationId, lastRefusal.omitted);
    }
    lastRefusal = undefined;
  };
  const clearRefusal = (): void => {
    refusalStreak = 0;
    deps.onStanding?.(undefined);
  };
  const refuse = (claimed: WorkerPreflightRefusal, commandId: string, turn: Turn) => {
    const preflightRefusal = WorkerPreflightRefusalSchema.parse(claimed);
    if (refusalStreak > 0 && lastRefusal !== undefined && lastRefusal.refusal.code === preflightRefusal.code
      && lastRefusal.refusal.summary === preflightRefusal.summary && lastRefusal.refusal.runId === preflightRefusal.runId) {
      lastRefusal.omitted++;
    } else {
      finishRefusal();
      const result = reportWorkerAdmissionRefusal(deps, preflightRefusal, commandId, 0);
      lastRefusal = { refusal: preflightRefusal, correlationId: commandId, omitted: result === "budget-full" ? 1 : 0 };
    }
    if (deps.exitWhenIdle) {
      loop.status.preflightRefusal = preflightRefusal;
      loop.status.stopped = "preflight-refused";
      return true;
    }
    refusalStreak += 1;
    const delay = Math.min(PREFLIGHT_RETRY_CAP_MS, (deps.idleCadence?.() ?? deps.idleRepollMs) * 2 ** (refusalStreak - 1));
    turn.idleDelayMs = delay;
    deps.onStanding?.(WorkerRefusalStandingSchema.parse({
      code: preflightRefusal.code, retryAt: new Date(clock.nowMs() + delay).toISOString(),
      ...(preflightRefusal.summary === undefined ? {} : { summary: preflightRefusal.summary }),
    }));
    return false;
  };
  return { finishRefusal, clearRefusal, refuse };
}

async function execute(loop: WorkerLoop, run: RunRecord, current: RunRecord, observed: ReturnType<typeof monitor>) {
  const { deps, sessions } = loop;
  const { claim, runController } = observed;
  const execution = deps.resolveExecution === undefined
    ? (run.envelope.workflow === deps.descriptor.id ? { descriptor: deps.descriptor, stores: deps.stores } : undefined)
    : deps.resolveExecution(run);
  if (execution === undefined || execution.descriptor.id !== run.envelope.workflow
    || execution.descriptor.version !== run.envelope.descriptorVersion
    || execution.descriptor.contractFingerprint !== run.envelope.contractFingerprint) throw new Error("worker-execution-descriptor-unavailable");
  await sessions.parkForExecution(run.envelope.workflow, execution.stores);
  sessions.configureExecution(run.envelope.workflow, execution.stores);
  const resources = current.cancelRequested === true ? undefined : deps.resourcesForRun?.(run);
  if (resources !== undefined) sessions.configureRunResources(resources);
  const taskDeadlineMs = resources?.taskDeadlineMs ?? deps.taskDeadlineMs;
  const providers = resources === undefined ? deps.providers : resources.providers;
  const writeSequencer = deps.writeSequencer ?? deps.writeSequencerFor?.(sessions, taskDeadlineMs, execution.stores);
  return runClaim(loop, { run, claim, runController, execution, taskDeadlineMs, providers, writeSequencer, resources });
}

function runClaim(loop: WorkerLoop, active: {
  run: RunRecord; claim: ReturnType<typeof monitor>["claim"]; runController: AbortController;
  execution: Pick<WorkerLoopDependencies, "descriptor" | "stores">; taskDeadlineMs: number;
  providers: WorkerLoopDependencies["providers"]; writeSequencer: WorkerLoopDependencies["writeSequencer"];
  resources: WorkerRunResources | undefined;
}) {
  const { deps, clock, emitter, sessions, retainCallback, debugEvents } = loop;
  const { run, claim, runController, execution, taskDeadlineMs, providers, writeSequencer, resources } = active;
  return withBoundRunConfigFingerprint(
    sessions,
    run.envelope.configFingerprint,
    () => executeClaimedRun({
      descriptor: execution.descriptor,
      stores: execution.stores,
      authority: deps.authority,
      lifecycle: deps.lifecycle,
      sessions,
      emitter,
      clock,
      ids: deps.ids,
      scheduler: deps.scheduler,
      taskDeadlineMs,
      log: deps.log,
      debugEvents,
      retainCallback,
      ...(deps.flushDiagnostics === undefined ? {} : { flushDiagnostics: deps.flushDiagnostics }),
      ...(deps.taskNotes === undefined ? {} : { taskNotes: deps.taskNotes }),
      ...(writeSequencer === undefined ? {} : { writeSequencer }),
      ...(deps.childRuns === undefined ? {} : { childRuns: deps.childRuns }),
      ...(deps.gateSources === undefined ? {} : { gateSources: deps.gateSources }),
      ...(deps.diagnostics === undefined ? {} : { diagnostics: deps.diagnostics }),
      ...(providers === undefined ? {} : { providers }),
      ...(resources?.publishCheckpoint === undefined ? {} : { publishCheckpoint: resources.publishCheckpoint }),
      ...(deps.artifacts === undefined ? {} : { artifacts: deps.artifacts }),
      ...(deps.artifactProjector === undefined ? {} : { artifactProjector: deps.artifactProjector }),
    }, { run, claim, signal: runController.signal }),
    { browserMode: run.envelope.browserMode,
    screenshotContext: {
      runId: run.envelope.runId,
      descriptorFingerprint: run.envelope.contractFingerprint,
    } },
  );
}

async function activeTurn(loop: WorkerLoop, run: RunRecord, activity: Activity) {
  const { deps, recordTransition, outcomes } = loop;
  const current = readClaimedRun(deps.authority, run.envelope.runId);
  if (activity.idle) recordTransition("worker-active");
  activity.idle = false;
  const observed = monitor(loop, run, current);
  try {
    const outcome = await execute(loop, run, current, observed);
    if (loop.status.heartbeatFailure !== undefined) return true;
    if (outcomes.length === WORKER_REPORT_OUTCOME_LIMIT) outcomes.shift();
    outcomes.push(outcome); assertNoSignInHold(deps.authority.authority.failures, outcome);
    return false;
  } finally {
    observed.stop();
  }
}

async function idleTurn(loop: WorkerLoop, activity: Activity, turn: Turn, notBefore: string | undefined) {
  const { deps, clock, recordTransition, sessions } = loop;
  if (!activity.idle) recordTransition("worker-idle");
  activity.idle = true;

  const decision = deps.exitWhenIdle
    ? decideIdleClaim({ exitWhenIdle: true, notBefore })
    : notBefore === undefined
      ? decideIdleClaim({ exitWhenIdle: false, cadenceMs: deps.idleCadence?.() ?? deps.idleRepollMs })
      : decideIdleClaim({ exitWhenIdle: false, notBefore, nowMs: clock.nowMs(), cadenceMs: deps.idleCadence?.() ?? deps.idleRepollMs });
  if (decision.kind === "exit") {
    loop.status.stopped = "idle";
    return true;
  }
  if (activity.parksWhenIdle) await sessions.closeAll("parked");
  turn.idleDelayMs = decision.delayMs;
  turn.idleWake = turn.workAvailable;
  return false;
}

async function claimTurn(loop: WorkerLoop, activity: Activity, turn: Turn) {
  const { deps, workflowId, workerId, configFingerprint, instant, undeliveredTransitions, sessions } = loop;
  try {
    const claimRequest = {
      commandId: lifecycleCommandId("claim", { workerId, nonce: deps.ids.uuid() }),
      workflow: workflowId,
      workerId,
      now: instant(),
      ...(configFingerprint === undefined ? {} : { configFingerprint }),
    };
    const claimed = await claimPastSettledCancellations(deps.claimNext, claimRequest, sessions);
    if (claimed.state === "preflight-refused") return activity.refuse(claimed, claimRequest.commandId, turn);
    activity.clearRefusal();
    if (claimed.state === "refused" && claimed.refusal.reason === "none-eligible") {
      return await idleTurn(loop, activity, turn, claimed.refusal.notBefore);
    }
    return await activeTurn(loop, requireLifecycleApplied(claimed), activity);
  } finally {
    deps.claimTurn?.end();
    for (const state of undeliveredTransitions.splice(0)) {
      deliverSettlementDiagnostic(() => deps.log.warn("Worker lifecycle diagnostic delivery failed.", { workerId, state }), deps.log);
    }
    if (turn.idleDelayMs !== undefined) await boundedWait(deps, turn.idleDelayMs, turn.idleWake);
  }
}

export async function claimTurns(loop: WorkerLoop) {
  const { deps } = loop;
  const parksWhenIdle = descriptorRuntimeNodes(deps.descriptor).some(node => node.kind === "child-run");
  const activity = { idle: false, parksWhenIdle, ...refusals(loop) };
  while (!deps.stopSignal.aborted) {
    const workAvailable = deps.watchForWork?.();
    const directive = deps.controlPoll?.() ?? "run";
    if (directive === "stop") {
      loop.status.stopped = "stop-directive";
      break;
    }
    if (directive === "pause" || deps.claimTurn?.begin() === false) {
      await boundedWait(deps, deps.idleCadence?.() ?? deps.idleRepollMs, workAvailable);
      continue;
    }
    if (await claimTurn(loop, activity, { workAvailable })) break;
  }
  activity.finishRefusal();
}
