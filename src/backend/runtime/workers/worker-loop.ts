export { WorkerPoolMemberSchema, type WorkerPoolMember } from "../../../models/run/worker-slot.js";
import type { WorkerBrowserObservation } from "../../../models/run/worker-control.js";
import type { RunRecord } from "../../../models/run/record.js";
import { z } from "zod";
import { WorkerPreflightRefusalSchema, WorkerRefusalStandingSchema, type WorkerPreflightRefusal, type WorkerRefusalStanding } from "../../../models/preflight/preflight-contract.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { CURRENT_DIAGNOSTIC_SAFETY_VERSION } from "../../../models/trust/failure.js";
import type { TaskLogger } from "../../../workflow-kit/task.js";
import type { TaskStoreRegistry } from "../../../workflow-kit/task-registry.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { IdFactory } from "../../../rules/identity/identifiers.js";
import { FingerprintSchema, WorkerIdSchema, WorkflowIdSchema, type WorkerId, type WorkflowId } from "../../../rules/identity/ids.js";
import type { BrowserPresentationMode } from "../../../models/run/envelope.js";
import type { ContentAddressedArtifactWriter } from "../../../workflow-kit/artifacts.js";
import type { RunDiagnosticCapture } from "../../../workflow-kit/diagnostics.js";
import type { RunBrowserScreenshotCapture } from "../../../workflow-kit/diagnostics.js";
import type { NoteTimelineWriter } from "../../storage/events/note-timeline-writer.js";
import { emitOptionalDiagnostic } from "../../logs/debug-events.js";
import type { GateSourceRuntime } from "../gates/gate-source-runtime.js";
import type { MonotonicDeadlineScheduler } from "../scheduling/deadline-scheduler.js";
import { executeClaimedRun } from "../execution/run-executor.js";
import { deliverSettlementDiagnostic } from "../execution/settlement-diagnostics.js";
import {
  RunControlAbortError,
  RunExecutionOutcomeSchema,
  type RunExecutionOutcome,
} from "../execution/run-execution-outcome.js";
import type {
  ChildRunExecutor,
  RunArtifactProjector,
  RunExecutionAuthority,
} from "../execution/run-execution-contract.js";
import type { RunProviderWiring } from "../execution/run-execution-task.js";
import type { WriteSequencer } from "../execution/run-execution-write.js";
import {
  browserSessionSpanPath,
  ExecutorSpanEventSchema,
  workerSpanPath,
  type SpanEmitter,
} from "../../logs/span-emitter.js";
import {
  withBoundRunConfigFingerprint,
  WorkerSessionManager,
  WorkerSessionClosureUnprovedError,
  type WorkerBrowserSessionFactory,
  type WorkerSessionEvent,
} from "./worker-sessions.js";
import type { DuoCeremonyGateFactory } from "../gates/duo-ceremony-gate.js";
import { decideIdleClaim } from "../policies/idle-claim.js";
import { WorkerPoolError } from "./worker-pool.js";
import { lifecycleCommandId, requireLifecycleApplied, type WorkerRunLifecyclePort, type RunMutationOutcome } from "../../runs/lifecycle/run-record-service.js";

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
const PREFLIGHT_RETRY_CAP_MS = 60_000;
const WORKER_REPORT_OUTCOME_LIMIT = 32;

function readClaimedRun(authority: RunExecutionAuthority, runId: RunRecord["envelope"]["runId"]): RunRecord {
  const current = authority.authority.runs.get(runId);
  if (current === undefined) throw new WorkerPoolError("RUN_READ_UNAVAILABLE", { detail: { field: "claimed-run" } });
  return current;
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
  readonly authority: RunExecutionAuthority;
  readonly lifecycle: WorkerRunLifecyclePort;
  readonly sessionFactory: WorkerBrowserSessionFactory;
  readonly emitter: SpanEmitter;
  readonly clock: Clock;
  readonly ids: IdFactory;
  readonly scheduler: MonotonicDeadlineScheduler;
  readonly taskDeadlineMs: number;
  // Session acquisition has its own bound, separate from the task deadline.
  readonly sessionAcquireMs: number;
  // Envelopes without browserMode use the configured compatibility mode.
  readonly defaultBrowserMode?: BrowserPresentationMode;

  readonly duoCeremony: DuoCeremonyGateFactory;
  readonly heartbeatIntervalMs: number;
  readonly idleRepollMs: number;
  readonly log: TaskLogger;
  /** Run messages and browser actions; transaction callbacks stay outside this sink. */
  readonly taskNotes?: Pick<NoteTimelineWriter, "emitRunLog" | "emitRunAction">;
  /** Stop claiming and shut the worker down; the active run finishes first. */
  readonly stopSignal: AbortSignal;
  // drainOnce returns at the first idle poll; otherwise the loop runs until stopSignal.
  readonly exitWhenIdle: boolean;
  readonly writeSequencer?: WriteSequencer;

  readonly writeSequencerFor?: (sessions: WorkerSessionManager, taskDeadlineMs:number, stores: TaskStoreRegistry) => WriteSequencer;
  readonly childRuns?: ChildRunExecutor;
  readonly gateSources?: GateSourceRuntime;
  /** Ref operator-trust's automatic bundle capture; absent means no bundle is minted. */
  readonly diagnostics?: RunDiagnosticCapture;
  /** Explicit per-run screenshot persistence, executed while a lease owns its page. */
  readonly browserScreenshotCapture?: RunBrowserScreenshotCapture;

  readonly providers?: RunProviderWiring;
  readonly artifacts?: ContentAddressedArtifactWriter;
  /** Ref data-intake-and-edit-data's blocking sink projector; absent, a declaring node fails loud. */
  readonly artifactProjector?: RunArtifactProjector;

  /** Read between runs: the parent's pause (the slot) or stop request. */
  readonly controlPoll?: () => "run" | "pause" | "stop";
  /** The child's one turn shared with parent controls: `begin` is false while a control runs. */
  readonly claimTurn?: Readonly<{ begin(): boolean; end(): void }>;
  readonly watchForWork?: () => AbortSignal;
  /** Hands the loop's session manager to the child's parent-request handlers. */
  readonly bindSessions?: (sessions: WorkerSessionManager) => void;
  readonly browserActivity?: (activity: "acquiring" | "authenticating" | "closing") => () => void;
  readonly browserObservation?: (observation: WorkerBrowserObservation) => void;

  readonly configFingerprint?: string;
  /** The standing refusal the parent shows on the worker card. Cleared with `undefined`. */
  readonly onStanding?: (refusal: WorkerRefusalStanding | undefined) => void;
  /** Receives the closure error behind an unproved report, so the worker exit can name its causes. */
  readonly onClosureUnproved?: (error: WorkerSessionClosureUnprovedError) => void;
  /** Production claim gate comparing the exact boot/current epochs inside one SQLite transaction. */
  readonly claimNext: (
    input: WorkerClaimRequest,
    sessions: WorkerSessionManager,
  ) => RunMutationOutcome | WorkerPreflightRefusal | Promise<RunMutationOutcome | WorkerPreflightRefusal>;
}

export const WorkerLoopReportSchema = z.strictObject({
  workerId: z.string().min(1),
  workflowId: z.string().min(1),
  /** Recent outcomes in execution order; the run store owns full history. */
  outcomes: z.array(RunExecutionOutcomeSchema),
  /** `stop-directive` = the durable lease directive said stop, between items. */
  stopped: z.enum(["idle", "stop-signal", "stop-directive", "preflight-refused"]),
  closure: z.enum(["proved", "unproved"]),
  preflightRefusal: WorkerPreflightRefusalSchema.optional(),
}).superRefine((report, context) => {
  if ((report.stopped === "preflight-refused") !== (report.preflightRefusal !== undefined)) {
    context.addIssue({ code: "custom", path: ["preflightRefusal"], message: "a preflight stop requires its exact refusal" });
  }
});
export type WorkerLoopReport = z.infer<typeof WorkerLoopReportSchema>;

/** Renew exactly one claim on a fixed cadence; a lost claim aborts the run. */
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

async function boundedWait(
  scheduler: MonotonicDeadlineScheduler,
  clock: Clock,
  ms: number,
  stopSignal: AbortSignal,
  workAvailable?: AbortSignal,
): Promise<void> {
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

export async function runWorkerLoop(deps: WorkerLoopDependencies): Promise<WorkerLoopReport> {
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
      // Report after the claim turn so diagnostic delivery cannot interrupt execution or parking.
      undeliveredTransitions.push(reason);
    }
  };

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
    onEvent: (event: WorkerSessionEvent): void => {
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
      // resets are lease hygiene, not span boundaries.
    },
  });

  if (deps.writeSequencer !== undefined && deps.writeSequencerFor !== undefined) {
    throw new Error(
      `worker ${workerId} received both writeSequencer and writeSequencerFor; exactly one seam may own the sequencer`,
    );
  }


  emit({ t: "span.started", kind: "worker", workerId, spanPath: workerPath, name: workflowId });
  deps.bindSessions?.(sessions);

  const callbacks = new Map<Promise<unknown>, Readonly<{ runId: string; claimGeneration: number; attempt: number }>>();
  const retainCallback = (identity: Readonly<{ runId: string; claimGeneration: number; attempt: number }>, operation: Promise<unknown>) => {
    callbacks.set(operation, identity);
    void operation.then(() => { callbacks.delete(operation); }, () => { callbacks.delete(operation); });
  };
  const outcomes: RunExecutionOutcome[] = [];
  const drainFailures: unknown[] = [];
  let heartbeatFailure: Error | undefined;
  let stopped: WorkerLoopReport["stopped"] = "stop-signal";
  let preflightRefusal: WorkerPreflightRefusal | undefined;
  try {
    const parksWhenIdle = descriptorRuntimeNodes(deps.descriptor).some(node => node.kind === "child-run");
    let idle = false;
    let refusalStreak = 0;
    let lastRefusal: { refusal: WorkerPreflightRefusal; correlationId: string; omitted: number } | undefined;
    const reportRefusal = (refusal: WorkerPreflightRefusal, correlationId: string, omitted: number) =>
      emitOptionalDiagnostic(() => deps.debugEvents?.emit({ category: "worker", phase: "failed", correlationId,
        area: "worker-admission", code: refusal.code, reason: "operation-refused",
        ...(refusal.summary === undefined ? {} : { message: refusal.summary }), ...(omitted > 0 ? { omitted } : {}) }, { kind: "worker", workerId }));
    const finishRefusal = () => {
      if (lastRefusal !== undefined && lastRefusal.omitted > 0) {
        reportRefusal(lastRefusal.refusal, lastRefusal.correlationId, lastRefusal.omitted);
      }
      lastRefusal = undefined;
    };
    const clearRefusal = (): void => {
      refusalStreak = 0;
      deps.onStanding?.(undefined);
    };
    while (!deps.stopSignal.aborted) {
      // Between items only: the active run always settles before the next poll.
      const workAvailable = deps.watchForWork?.();
      const directive = deps.controlPoll?.() ?? "run";
      if (directive === "stop") {
        stopped = "stop-directive";
        break;
      }
      if (directive === "pause" || deps.claimTurn?.begin() === false) {
        // Paused, or a parent control holds the turn: claim nothing and re-poll on the bounded idle cadence.
        await boundedWait(deps.scheduler, clock, (deps.idleCadence?.() ?? deps.idleRepollMs), deps.stopSignal, workAvailable);
        continue;
      }
      let idleDelayMs: number | undefined;
      let idleWake: AbortSignal | undefined;
      try {
      const claimRequest = {
        commandId: lifecycleCommandId("claim", { workerId, nonce: deps.ids.uuid() }),
        workflow: workflowId,
        workerId,
        now: instant(),
        ...(configFingerprint === undefined ? {} : { configFingerprint }),
      };
      const claimed = await deps.claimNext(claimRequest, sessions);
      if (claimed.state === "preflight-refused") {
        preflightRefusal = WorkerPreflightRefusalSchema.parse(claimed);
        if (refusalStreak > 0 && lastRefusal !== undefined && lastRefusal.refusal.code === preflightRefusal.code
          && lastRefusal.refusal.summary === preflightRefusal.summary && lastRefusal.refusal.runId === preflightRefusal.runId) {
          lastRefusal.omitted++;
        } else {
          finishRefusal();
          const result = reportRefusal(preflightRefusal, claimRequest.commandId, 0);
          lastRefusal = { refusal: preflightRefusal, correlationId: claimRequest.commandId, omitted: result === "budget-full" ? 1 : 0 };
        }
        if (deps.exitWhenIdle) { stopped = "preflight-refused"; break; }
        // A pool worker stays up. Each consecutive refusal doubles the idle cadence, capped at a minute.
        refusalStreak += 1;
        const delay = Math.min(PREFLIGHT_RETRY_CAP_MS, (deps.idleCadence?.() ?? deps.idleRepollMs) * 2 ** (refusalStreak - 1));
        idleDelayMs = delay;
        deps.onStanding?.(WorkerRefusalStandingSchema.parse({
          code: preflightRefusal.code, retryAt: new Date(clock.nowMs() + delay).toISOString(),
          ...(preflightRefusal.summary === undefined ? {} : { summary: preflightRefusal.summary }),
        }));
        preflightRefusal = undefined;
        continue;
      }
      if (claimed.state === "refused" && claimed.refusal.reason === "none-eligible") {
        clearRefusal();
        if (!idle) recordTransition("worker-idle");
        idle = true;
        const notBefore = claimed.refusal.notBefore;
        const decision = deps.exitWhenIdle
          ? decideIdleClaim({ exitWhenIdle: true, notBefore })
          : notBefore === undefined
            ? decideIdleClaim({ exitWhenIdle: false, cadenceMs: deps.idleCadence?.() ?? deps.idleRepollMs })
            : decideIdleClaim({ exitWhenIdle: false, notBefore, nowMs: clock.nowMs(), cadenceMs: deps.idleCadence?.() ?? deps.idleRepollMs });
        if (decision.kind === "exit") {
          stopped = "idle";
          break;
        }
        // No browser stays open while a parent waits on a gate or on its children.
        if (parksWhenIdle) await sessions.closeAll("parked");
        idleDelayMs = decision.delayMs;
        idleWake = workAvailable;
        continue;
      }

      clearRefusal();
      const run = requireLifecycleApplied(claimed);
      const current = readClaimedRun(deps.authority, run.envelope.runId);
      if (idle) recordTransition("worker-active");
      idle = false;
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
      // A pause request or a cancellation (row Cancel, or Stop's reset Cancel) cancels the current step; a fenced write finishes first.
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
          heartbeatFailure = new Error("worker claim heartbeat renewal failed", { cause });
          runController.abort(heartbeatFailure);
        },
      });
      try {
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
        const writeSequencer = deps.writeSequencer ?? deps.writeSequencerFor?.(sessions,taskDeadlineMs,execution.stores);

        const outcome = await withBoundRunConfigFingerprint(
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
            debugEvents: deps.debugEvents,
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
          run.envelope.browserMode,
          {
            runId: run.envelope.runId,
            descriptorFingerprint: run.envelope.contractFingerprint,
          },
        );
        if (heartbeatFailure !== undefined) break;
        if (outcomes.length === WORKER_REPORT_OUTCOME_LIMIT) outcomes.shift();
        outcomes.push(outcome);
      } finally {
        workPolling = false;
        workPoll.cancel();
        heartbeat.stop();
        deps.stopSignal.removeEventListener("abort", onStop);
      }
      } finally {
        deps.claimTurn?.end();
        for (const state of undeliveredTransitions.splice(0)) {
          deliverSettlementDiagnostic(() => deps.log.warn("Worker lifecycle diagnostic delivery failed.", { workerId, state }), deps.log);
        }
        if (idleDelayMs !== undefined) await boundedWait(deps.scheduler, clock, idleDelayMs, deps.stopSignal, idleWake);
      }
    }
    finishRefusal();
  } catch (error) {
    drainFailures.push(error);
  }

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
  return WorkerLoopReportSchema.parse({ workerId, workflowId, outcomes, stopped,
    closure: closureFailure === undefined ? "proved" : "unproved",
    ...(preflightRefusal === undefined ? {} : { preflightRefusal }) });
}


export const WORK_CONTROL_POLL_MS = 250;
