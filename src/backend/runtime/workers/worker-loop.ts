import type { WorkerBrowserObservation } from "../../../models/run/worker-control.js";
import type { RunRecord } from "../../../models/run/record.js";
import { z } from "zod";
import { WorkerPreflightRefusalSchema, type WorkerPreflightRefusal, type WorkerRefusalStanding } from "../../../models/preflight/preflight-contract.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { CURRENT_DIAGNOSTIC_SAFETY_VERSION } from "../../../models/trust/failure.js";
import type { TaskLogger } from "../../../workflow-kit/task.js";
import type { TaskStoreRegistry } from "../../../workflow-kit/task-registry.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { IdFactory } from "../../../rules/identity/identifiers.js";
import { FingerprintSchema, WorkerIdSchema, WorkflowIdSchema, type WorkerId, type WorkflowId } from "../../../rules/identity/ids.js";
import type { BrowserPresentationMode } from "../../../models/run/envelope.js";
import type { ContentAddressedArtifactWriter } from "../../../workflow-kit/artifacts.js";
import type { RunDiagnosticCapture } from "../../../workflow-kit/diagnostics.js";
import type { RunBrowserScreenshotCapture } from "../../../workflow-kit/diagnostics.js";
import type { NoteTimelineWriter } from "../../storage/events/note-timeline-writer.js";
import type { GateSourceRuntime } from "../gates/gate-source-runtime.js";
import type { MonotonicDeadlineScheduler } from "../scheduling/deadline-scheduler.js";
import { deliverSettlementDiagnostic } from "../execution/settlement-diagnostics.js";
import { RunControlAbortError, RunExecutionOutcomeSchema, type RunExecutionOutcome } from "../execution/run-execution-outcome.js";
import type { ChildRunExecutor, RunArtifactProjector, RunExecutionAuthority } from "../execution/run-execution-contract.js";
import type { RunProviderWiring } from "../execution/run-execution-task.js";
import type { WriteSequencer } from "../execution/run-execution-write.js";
import { browserSessionSpanPath, ExecutorSpanEventSchema, workerSpanPath, type SpanEmitter } from "../../logs/span-emitter.js";
import { WorkerSessionManager, WorkerSessionClosureUnprovedError, type WorkerBrowserSessionFactory, type WorkerSessionEvent } from "./worker-sessions.js";
import type { DuoCeremonyGateFactory } from "../gates/duo-ceremony-gate.js";
import type { SignInHoldFailures } from "./worker-sign-in-hold.js";
import { lifecycleCommandId, requireLifecycleApplied, type WorkerRunLifecyclePort, type RunMutationOutcome } from "../../runs/lifecycle/run-record-service.js";
import { claimTurns } from "./worker-turn.js";

export { WorkerPoolMemberSchema, type WorkerPoolMember } from "../../../models/run/worker-slot.js";
type WorkerClaimRequest = Readonly<{
  commandId: string;
  workflow: WorkflowId;
  workerId: WorkerId;
  now: string;
  configFingerprint?: string;
}>;

export interface WorkerRunResources {
 readonly publishCheckpoint?: import("../execution/run-execution-contract.js").RunExecutorDependencies["publishCheckpoint"];
 readonly sessionFactory: WorkerBrowserSessionFactory;
 readonly duoCeremony: DuoCeremonyGateFactory;
 readonly taskDeadlineMs: number;
 readonly sessionAcquireMs: number;
 readonly defaultBrowserMode: BrowserPresentationMode;
 readonly providers?: RunProviderWiring;
}

export interface WorkerLoopDependencies {
  readonly flushDiagnostics?: () => Promise<void>;
  readonly debugEvents?: import("../execution/run-execution-contract.js").RunExecutorDependencies["debugEvents"];
 readonly resourcesForRun?: (run:RunRecord)=>WorkerRunResources;
 readonly idleCadence?: ()=>number;
  readonly workflowId: WorkflowId;
  readonly workerId: WorkerId;
  readonly descriptor: AnyWorkflowDescriptor;
  readonly stores: TaskStoreRegistry;
  readonly resolveExecution?: (run: RunRecord) => Readonly<{ descriptor: AnyWorkflowDescriptor; stores: TaskStoreRegistry }> | undefined;
  readonly authority: RunExecutionAuthority & SignInHoldFailures;
  readonly lifecycle: WorkerRunLifecyclePort;
  readonly sessionFactory: WorkerBrowserSessionFactory;
  readonly emitter: SpanEmitter;
  readonly clock: Clock;
  readonly ids: IdFactory;
  readonly scheduler: MonotonicDeadlineScheduler;
  readonly taskDeadlineMs: number;
  readonly sessionAcquireMs: number;
  readonly defaultBrowserMode?: BrowserPresentationMode;

  readonly duoCeremony: DuoCeremonyGateFactory;
  readonly heartbeatIntervalMs: number;
  readonly idleRepollMs: number;
  readonly log: TaskLogger;
  readonly taskNotes?: Pick<NoteTimelineWriter, "emitRunLog" | "emitRunAction">;
  readonly stopSignal: AbortSignal;
  readonly exitWhenIdle: boolean;
  readonly writeSequencer?: WriteSequencer;

  readonly writeSequencerFor?: (sessions: WorkerSessionManager, taskDeadlineMs:number, stores: TaskStoreRegistry) => WriteSequencer;
  readonly childRuns?: ChildRunExecutor;
  readonly gateSources?: GateSourceRuntime;
  readonly diagnostics?: RunDiagnosticCapture;
  readonly browserScreenshotCapture?: RunBrowserScreenshotCapture;

  readonly providers?: RunProviderWiring;
  readonly artifacts?: ContentAddressedArtifactWriter;
  readonly artifactProjector?: RunArtifactProjector;

  readonly controlPoll?: () => "run" | "pause" | "stop";
  readonly claimTurn?: Readonly<{ begin(): boolean; end(): void }>;
  readonly watchForWork?: () => AbortSignal;
  readonly bindSessions?: (sessions: WorkerSessionManager) => void;
  readonly browserActivity?: (activity: "acquiring" | "authenticating" | "closing") => () => void;
  readonly browserObservation?: (observation: WorkerBrowserObservation) => void;

  readonly configFingerprint?: string;
  readonly onStanding?: (refusal: WorkerRefusalStanding | undefined) => void;
  readonly onClosureUnproved?: (error: WorkerSessionClosureUnprovedError) => void;
  readonly claimNext: (
    input: WorkerClaimRequest,
    sessions: WorkerSessionManager,
  ) => RunMutationOutcome | WorkerPreflightRefusal | Promise<RunMutationOutcome | WorkerPreflightRefusal>;
}

export const WorkerLoopReportSchema = z.strictObject({
  workerId: z.string().min(1),
  workflowId: z.string().min(1),
  outcomes: z.array(RunExecutionOutcomeSchema),
  stopped: z.enum(["idle", "stop-signal", "stop-directive", "preflight-refused"]),
  closure: z.enum(["proved", "unproved"]),
  preflightRefusal: WorkerPreflightRefusalSchema.optional(),
}).superRefine((report, context) => {
  if ((report.stopped === "preflight-refused") !== (report.preflightRefusal !== undefined)) {
    context.addIssue({ code: "custom", path: ["preflightRefusal"], message: "a preflight stop requires its exact refusal" });
  }
});
export type WorkerLoopReport = z.infer<typeof WorkerLoopReportSchema>;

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

function workerIdentity(deps: WorkerLoopDependencies) {
  const workflowId = WorkflowIdSchema.parse(deps.workflowId);
  const workerId = WorkerIdSchema.parse(deps.workerId);
  const configFingerprint = deps.configFingerprint === undefined
    ? undefined
    : FingerprintSchema.parse(deps.configFingerprint);
  const { emitter, clock } = deps;
  const streamId = deps.ids.uuid();
  const workerPath = `${workerSpanPath(workflowId, workerId)}#${streamId}`;
  const instant = (): string => clock.now().toISOString();
  const emit = (event: Readonly<Record<string, unknown>>): void => {
    emitter.emit(ExecutorSpanEventSchema.parse({ ts: instant(), workflow: workflowId, ...event }));
  };

  const undeliveredTransitions: string[] = [];
  const recordTransition = (reason: "worker-idle" | "worker-active" | "sessions-parking"): void => {
    try {
      deps.debugEvents?.emit({
        category: "worker", phase: "started", area: "worker-lifecycle", reason, correlationId: streamId,
      }, { kind: "worker", workerId });
    } catch {
      undeliveredTransitions.push(reason);
    }
  };
  return { deps, workflowId, workerId, configFingerprint, emitter, clock, workerPath, instant, emit, undeliveredTransitions, recordTransition };
}

function sessionEvent(worker: ReturnType<typeof workerIdentity>, event: WorkerSessionEvent) {
  const { deps, workerPath, workerId, workflowId, emit } = worker;
  const spanPath = browserSessionSpanPath(workflowId, workerId, event.system, event.sessionId);
  if (event.type === "browser-session:start") {
    emit({
      t: "span.started", kind: "browser", workerId, spanPath, parentSpanPath: workerPath,
      name: `browser-session:${event.system}`, system: event.system,
    });
    return;
  }
  if (event.type === "browser-session:close") {
    const clean = event.reason === "operator-reopen"
      || event.reason === "fresh-boundary"
      || event.reason === "parked"
      || event.reason === "worker-stop";
    deliverSettlementDiagnostic(() => emit({
      t: "span.ended", kind: "browser", workerId, spanPath, parentSpanPath: workerPath,
      outcome: clean ? "done" : "failed",
      ...(clean
        ? {}
        : {
          diagnosticSafetyVersion: CURRENT_DIAGNOSTIC_SAFETY_VERSION,
          errorSummary: `browser session closed as ${event.reason}`,
        }),
    }), deps.log);
  }
}

function openSessions(worker: ReturnType<typeof workerIdentity>) {
  const { deps, workerPath, workerId, workflowId, emit, recordTransition, clock } = worker;
  const sessions = new WorkerSessionManager({
    onParking: () => recordTransition("sessions-parking"),
    workerId,
    workflowId,
    singleAcquisitionPerSystemPerClaim: deps.descriptor.capabilities?.singleAcquisitionPerSystemPerClaim,
    stores: deps.stores,
    factory: deps.sessionFactory,
    clock,
    scheduler: deps.scheduler,
    acquireDeadlineMs: deps.sessionAcquireMs,
    duoCeremony: deps.duoCeremony,
    ...(deps.defaultBrowserMode === undefined ? {} : { defaultBrowserMode: deps.defaultBrowserMode }),
    ...(deps.browserScreenshotCapture === undefined
      ? {}
      : { browserScreenshotCapture: deps.browserScreenshotCapture }),
    ...(deps.browserActivity === undefined ? {} : { onActivity: deps.browserActivity }),
    ...(deps.browserObservation === undefined ? {} : { onObservation: deps.browserObservation }),
    onFailure: failure => deliverSettlementDiagnostic(() => deps.debugEvents?.emit({ category: "session", phase: "failed", area: "browser-session",
      code: "BROWSER_SESSION_FAILED", reason: failure.reason, correlationId: failure.sessionId ?? deps.ids.uuid() }, { kind: "worker", workerId }), deps.log),
    onEvent: event => sessionEvent(worker, event),
  });

  if (deps.writeSequencer !== undefined && deps.writeSequencerFor !== undefined) {
    throw new Error(
      `worker ${workerId} received both writeSequencer and writeSequencerFor; exactly one seam may own the sequencer`,
    );
  }

  emit({ t: "span.started", kind: "worker", workerId, spanPath: workerPath, name: workflowId });
  deps.bindSessions?.(sessions);
  return sessions;
}

function monitor(worker: ReturnType<typeof workerIdentity>, run: RunRecord, current: RunRecord, onFailure: (error: Error) => void) {
  const { deps, workerId, clock } = worker;
  const claim = {
    workerId,
    claimGeneration: run.claimGeneration,
  };

  const runController = new AbortController();
  const onStop = (): void => {
    runController.abort(new Error(`worker ${workerId} received its stop signal mid-run`));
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
    workPoll = deps.scheduler.schedule(clock.monotonicMs() + WORK_CONTROL_POLL_MS, observeWork);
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
      onFailure(heartbeatFailure);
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

function loopState(deps: WorkerLoopDependencies) {
  const worker = workerIdentity(deps);
  const sessions = openSessions(worker);
  const callbacks = new Map<Promise<unknown>, Readonly<{ runId: string; claimGeneration: number; attempt: number }>>();
  const retainCallback = (identity: Readonly<{ runId: string; claimGeneration: number; attempt: number }>, operation: Promise<unknown>) => {
    callbacks.set(operation, identity);
    void operation.then(() => { callbacks.delete(operation); }, () => { callbacks.delete(operation); });
  };
  const outcomes: RunExecutionOutcome[] = [];
  const drainFailures: unknown[] = [];
  const stopped: WorkerLoopReport["stopped"] = "stop-signal";
  const status: { stopped: WorkerLoopReport["stopped"]; heartbeatFailure?: Error; preflightRefusal?: WorkerPreflightRefusal } = { stopped };
  return { ...worker, sessions, outcomes, drainFailures, status, retainCallback, debugEvents: deps.debugEvents,
    wait: (ms: number, wake?: AbortSignal) => boundedWait(deps, ms, wake),
    observe: (run: RunRecord, current: RunRecord) => monitor(worker, run, current, error => { status.heartbeatFailure = error; }),
  };
}

export type WorkerLoop = ReturnType<typeof loopState>;
function throwDrainFailure(loop: WorkerLoop, closureFailure?: WorkerSessionClosureUnprovedError) {
  const { workerId, drainFailures } = loop;
  const { heartbeatFailure } = loop.status;
  if (heartbeatFailure !== undefined) {
    const causes = closureFailure === undefined
      ? [heartbeatFailure, ...drainFailures]
      : [heartbeatFailure, closureFailure, ...drainFailures];
    if (causes.some(cause => cause instanceof WorkerSessionClosureUnprovedError)) {
      throw new WorkerSessionClosureUnprovedError(workerId, causes);
    }
    if (causes.length > 1) throw new AggregateError(causes, heartbeatFailure.message, { cause: heartbeatFailure.cause });
    throw heartbeatFailure;
  }
  if (drainFailures.length > 0) throw drainFailures.at(-1);
}

async function closeWorker(loop: WorkerLoop) {
  const { deps, workflowId, workerId, workerPath, emit, sessions, outcomes, drainFailures } = loop;
  const { stopped, heartbeatFailure, preflightRefusal } = loop.status;
  let closureFailure: WorkerSessionClosureUnprovedError | undefined;
  try {
    closureFailure = await sessions.closeAll("worker-stop").then(() => undefined, (error: unknown) => {
      if (!(error instanceof WorkerSessionClosureUnprovedError)) throw error;
      return error;
    });
    if (closureFailure !== undefined) deps.onClosureUnproved?.(closureFailure);
    const errorSummary = closureFailure !== undefined ? `worker ${workerId} browser session closure is unproved`
      : heartbeatFailure?.message ?? (preflightRefusal === undefined ? undefined : ERROR_CATALOG[preflightRefusal.code].text);
    deliverSettlementDiagnostic(() => emit({ t: "span.ended", kind: "worker", workerId, spanPath: workerPath,
      outcome: errorSummary === undefined && drainFailures.length === 0 ? "done" : "failed",
      ...(errorSummary === undefined ? {} : {
        diagnosticSafetyVersion: CURRENT_DIAGNOSTIC_SAFETY_VERSION,
        errorSummary,
      }),
    }), deps.log);
  } catch (error) {
    drainFailures.push(error);
  }
  throwDrainFailure(loop, closureFailure);
  return WorkerLoopReportSchema.parse({ workerId, workflowId, outcomes, stopped,
    closure: closureFailure === undefined ? "proved" : "unproved",
    ...(preflightRefusal === undefined ? {} : { preflightRefusal }) });
}

export async function runWorkerLoop(deps: WorkerLoopDependencies): Promise<WorkerLoopReport> {
  const loop = loopState(deps);
  try {
    await claimTurns(loop);
  } catch (error) {
    loop.drainFailures.push(error);
  }
  return closeWorker(loop);
}

export const WORK_CONTROL_POLL_MS = 250;
