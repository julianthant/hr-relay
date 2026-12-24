import { hasUncertainBrowserLaunch } from "../../runtime/browser/native-browser.js";
import { WorkerLogChannelError } from "../../storage/events/log-mutations.js";
import { RuntimeLifetimeLock, WorkerRuntimeLifetimeLock } from "../../storage/admission/lifetime-lock.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { blockedClaimCause, claimWithPreflight, workerPreflightRefusal } from "../preflight/worker-admission.js";
import { PreflightAdmissionRefusal } from "../../../rules/preflight/preflight-admission.js";
import { selectRunRuntime } from "../../runs/settings/run-settings.js";
import { RuntimeCustodyUncertainError } from "../../storage/maintenance/startup-person-stores.js";
import { withOperationProof } from "../../storage/configuration/credential-safe-file.js";
import { requireLifecycleApplied } from "../../runs/lifecycle/run-record-service.js";
import { runWorkerLoop, WorkerLoopReportSchema, type WorkerLoopReport } from "../../runtime/workers/worker-loop.js";
import { nextCancelledAnswer, readCancelledAnswer } from "../../runtime/writes/cancelled-save-read.js";
import { createWriteSequencer } from "../../runtime/writes/write-sequencer.js";
import { resolveConfigWithProvenance } from "../config/resolve.js";
import { readSettings } from "../../runtime/settings/settings-runtime.js";
import { emitFaultWithCauses } from "../../logs/debug-events.js";
import { createTimeoutDeadlineScheduler } from "../../runtime/scheduling/timeout-deadline-scheduler.js";

import { openWorker, type WorkerComposeInput, type WorkerContext } from "./worker-startup.js";
import { bindWorkerResources, listenForStop, prepareRun, workerServices, type WorkerCustody, type WorkerRuntime } from "./worker-services.js";
import { workerChannel } from "./worker-channel.js";
import { finishWorker } from "./worker-closure.js";
import type { WorkerLoopDependencies } from "../../runtime/workers/worker-loop.js";

export { createTimeoutDeadlineScheduler };

export { WORKER_HEARTBEAT_INTERVAL_MS, lineTaskLogger, parseWorkerArguments, type WorkerCliArguments, type WorkerComposeInput } from "./worker-startup.js";
export { workerActivityOf } from "./worker-channel.js";
export { workerSessionDiagnostics } from "./worker-services.js";
export { WorkerLaunchUncertainError, WorkerLaunchUncertainReportSchema } from "./worker-closure.js";

export async function composeWorkerRuntime(input: WorkerComposeInput): Promise<WorkerLoopReport> {
  if (!(input.lifetimeLock instanceof RuntimeLifetimeLock) && !(input.lifetimeLock instanceof WorkerRuntimeLifetimeLock)) throw new Error("worker-runtime-lifetime-lock-required");
  input.lifetimeLock.assertHeld();
  let failedClosure: unknown;
  let closureFailed = false;
  try {
    return await runOwnedWorker(input, database => {
      try { (input.closeDatabase ?? (opened => opened.close()))(database); }
      catch (error) { closureFailed = true; failedClosure = error; throw error; }
    });
  } catch (error) {
    if (closureFailed) throw new RuntimeCustodyUncertainError([error, failedClosure]);
    throw error;
  }
}

async function runOwnedWorker(input: WorkerComposeInput, closeDatabase: NonNullable<WorkerComposeInput["closeDatabase"]>): Promise<WorkerLoopReport> {
  const context = openWorker(input, closeDatabase);
  const { ids, debugEvents, workerId, workflowId } = context;
  const custody: WorkerCustody = { announcedWorkerReady: false, receivedProcessSignal: false };
  let runtimeError: unknown;
  const cleanupErrors: unknown[] = [];
  let runtimeReport: WorkerLoopReport | undefined;
  let bootRefusal: PreflightAdmissionRefusal | undefined;
  let accountClosureProven: boolean;
  try {
    runtimeReport = await executeWorker(context, custody, cleanupErrors, error => { bootRefusal = error; });
    checkWorkerReport(context, custody, runtimeReport);
  } catch (error) {
    const refusal = bootRefusal !== undefined && error === bootRefusal ? workerPreflightRefusal(error) : undefined;
    const refusedBeforeEffects = refusal !== undefined;
    const { setupRefusal } = custody;
    if (refusedBeforeEffects) {
      runtimeReport = WorkerLoopReportSchema.parse({ workerId, workflowId, outcomes: [], stopped: "preflight-refused", closure: "proved",
        preflightRefusal: refusal });
    } else runtimeError = error;
    try {
      if (refusal !== undefined) void debugEvents.emit({ category: "worker", phase: "failed", correlationId: ids.uuid(), area: "worker-runtime",
        code: refusal.code, ...(refusal.summary === undefined ? {} : { message: refusal.summary }), reason: "operation-refused" }, { kind: "worker", workerId });
      else if (setupRefusal !== undefined) void debugEvents.emit({ category: "worker", phase: "failed", correlationId: ids.uuid(), area: "worker-runtime",
        code: setupRefusal.code, message: setupRefusal.message, reason: "setup-refused" }, { kind: "worker", workerId });
      else emitFaultWithCauses(debugEvents, undefined, error, { category: "worker", area: "worker-runtime", code: "WORKER_RUNTIME_FAILED",
        reason: hasUncertainBrowserLaunch(error) ? "browser-closure-unproved" : "worker-failed", scope: { kind: "worker", workerId } });
    } catch (loggingError) { cleanupErrors.push(loggingError); }
  } finally {
    accountClosureProven = await stopResources(custody, cleanupErrors);
  }
  return finishWorker(context, custody, cleanupErrors, { runtimeError, runtimeReport, accountClosureProven });
}

async function stopResources(custody: WorkerCustody, cleanupErrors: unknown[]) {
  let accountClosureProven = false;
  const { resources, closeOcr, removeStopListeners } = custody;
  try { await resources?.stop(); } catch (error) { cleanupErrors.push(error); }
  try { await closeOcr?.(); accountClosureProven = true; }
  catch (error) { cleanupErrors.push(error); }
  removeStopListeners?.();
  return accountClosureProven;
}

async function executeWorker(context: WorkerContext, custody: WorkerCustody, cleanupErrors: unknown[],
  refuse: (error: PreflightAdmissionRefusal) => void) {
  const { input } = context;
  const services = workerServices(context);
  try {
    if (context.drain) {
      const { runtimePreflight } = services;
      const scope = runtimePreflight.currentScope();
      await runtimePreflight.admission.prepare(scope, input.stopSignal ?? new AbortController().signal);
      runtimePreflight.admission.assertReady(runtimePreflight.currentScope());
    }
  } catch (error) {
    if (error instanceof PreflightAdmissionRefusal && workerPreflightRefusal(error) !== undefined) refuse(error);
    throw error;
  }
  const timeline = services.startTimeline();
  await timeline.artifacts.ready;
  const runtime = bindWorkerResources(context, services, timeline, custody);
  listenForStop(runtime);
  const connection = workerChannel(runtime);
  return runWithGates(runtime, connection, cleanupErrors);
}

function checkWorkerReport(context: WorkerContext, custody: WorkerCustody, runtimeReport: WorkerLoopReport) {
  const { debugEvents, workerId } = context;
  const { channel: channelFailure } = context.failure;
  if (channelFailure !== undefined) throw channelFailure instanceof Error ? channelFailure : new Error("worker-ipc-channel-failed", { cause: channelFailure });
  if (runtimeReport.closure === "unproved") emitFaultWithCauses(debugEvents, undefined, custody.closureFailure, { category: "worker",
    area: "browser-session", code: "WORKER_SESSION_CLOSURE_UNPROVED", reason: "browser-closure-unproved", scope: { kind: "worker", workerId } });
}

type Connection = ReturnType<typeof workerChannel>;

async function runWithGates(runtime: WorkerRuntime, connection: Connection, cleanupErrors: unknown[]) {
  const { gateSources, stopController } = runtime;
  const { channel } = connection;
  let stopGateSources: () => Promise<void> = async () => undefined;
  try {
    stopGateSources = await gateSources.start(stopController.signal);
    return await runWorkerLoop(loopDependencies(runtime, connection));
  } catch (error) {
    if (!(error instanceof WorkerLogChannelError)) channel?.failed(error);
    throw error;
  } finally {
    try { await stopGateSources(); } catch (error) { cleanupErrors.push(error); }
  }
}

function loopDependencies(runtime: WorkerRuntime, connection: Connection): WorkerLoopDependencies {
  const { workflowId, workerId, execution, childRuns, database, lifecycle, gateSources, baselineResources, emitter, clock,
    ids, scheduler, resolved, heartbeatIntervalMs, log, debugEvents, taskNotes, logChannel, stopController, drain } = runtime;
  const { descriptor, resolveDescriptor } = execution;
  return {
    workflowId,
    workerId,
    descriptor,
    stores: execution.initialStores,
    childRuns,
    resolveExecution: run => {
      const target = resolveDescriptor(run.envelope.workflow);
      return target === undefined ? undefined : { descriptor: target, stores: execution.storesForExecution(target.id) };
    },
    authority: database,
    lifecycle,
    gateSources,
    sessionFactory: baselineResources.sessionFactory,
    emitter,
    clock,
    ids,
    scheduler,
    taskDeadlineMs: resolved.config.timeouts.taskMs,
    sessionAcquireMs: resolved.config.timeouts.sessionAcquireMs,
    defaultBrowserMode: resolved.config.browser.headless ? "headless" : "headed",
    duoCeremony: baselineResources.duoCeremony,
    heartbeatIntervalMs,
    idleRepollMs: resolved.config.daemon.idleRepollMs,
    log,
    debugEvents,
    taskNotes,
    ...(logChannel === undefined ? {} : { flushDiagnostics: logChannel.flush }),
    stopSignal: stopController.signal,
    exitWhenIdle: drain,
    ...connection.callbacks,
    configFingerprint: resolved.fingerprint,
    ...composeOwnedWorkerRuntime(runtime, connection),
    ...resourcePorts(runtime),
  };
}

function composeOwnedWorkerRuntime(runtime: WorkerRuntime, connection: Connection): Pick<WorkerLoopDependencies, "claimNext"> {
  const { assertCurrent, runtimePreflight, stopController, logChannel, log, debugEvents, workerId, database, input, lifecycle } = runtime;
  return {
    claimNext: async (request, sessions) => {
      assertCurrent();
      const answer = nextCancelledAnswer(database, request.workflow, request.now);
      if (answer !== undefined && !connection.control.stopRequested) {
        const { execution, ids, clock, scheduler, ownedResources, resolved } = runtime;
        const stores = await execution.prepareStores(request.workflow);
        const configureRun = () => {
          assertCurrent();
          sessions.configureExecution(request.workflow, stores);
          const resources = ownedResources.forRun(answer.run);
          sessions.configureRunResources(resources);
          return resources;
        };
        await readCancelledAnswer({ database, descriptor: execution.descriptor, workerId, ids, assertCurrent, sessions, configureRun, gateSources: runtime.gateSources,
          signal: stopController.signal, probe: { stores, clock, scheduler, taskDeadlineMs: resolved.config.timeouts.taskMs, log, sessions } }, answer);
      }
      assertCurrent();
      return claimWithPreflight({
        preflight: runtimePreflight, signal: stopController.signal,
        ...(logChannel === undefined ? {} : { beforeConfirmedWrite: logChannel.flush }),
        onObservationChanged: attempt => { log.warn("preflight observation changed during claim; re-preparing", { workerId, attempt }); },
        onPreparationRefused: blockedClaimCause(debugEvents, { kind: "worker", workerId }),
        candidateCurrent: run => database.authority.runs.get(run.envelope.runId)?.version === run.version,
        prepareRun: prepareRun(runtime, sessions),
        claim: admit => database.withAuthorityTransaction((repositories) => {
          assertCurrent();
          if (connection.control.stopRequested) return { state: "refused" as const, refusal: { reason: "none-eligible" as const } };
          input.afterClaimAdmissionCheck?.();
          const outcome = lifecycle.claimNext({ commandId: request.commandId,
            workflow: request.workflow, workerId: request.workerId, runtimeConfig: selectRunRuntime(repositories) }, admit);
          if (outcome.state === "refused" && outcome.refusal.reason !== "none-eligible") requireLifecycleApplied(outcome);
          if (outcome.state === "applied") connection.claimed(outcome.run.envelope.runId);
          return outcome;
        }),
      });
    },
  };
}

function resourcePorts(runtime: WorkerRuntime): Pick<WorkerLoopDependencies, "providers" | "resourcesForRun" | "idleCadence" | "artifacts" | "artifactProjector" | "writeSequencerFor" | "diagnostics" | "browserScreenshotCapture"> {
  const { baselineResources, assertCurrent, ownedResources, database, hostFacts, clock, admission, artifacts, artifactProjector,
    logChannel, lifecycle, emitter, ids, scheduler, log, diagnostics, browserScreenshotCapture } = runtime;
  return {
    providers: baselineResources.providers,
    resourcesForRun: run => { assertCurrent(); return ownedResources.forRun(run); },
    idleCadence: () => withOperationProof(() => resolveConfigWithProvenance(readSettings(database.authority).settings,hostFacts,clock,
      { stateRoot: admission.stateRoot, artifactRoot: admission.artifactRoot }).config.daemon.idleRepollMs),
    artifacts,
    artifactProjector,
    writeSequencerFor: (sessions, taskDeadlineMs, stores) => createWriteSequencer({
      ...(logChannel === undefined ? {} : { flushDiagnostics: logChannel.flush }),
      stores,
      authority: database,
      lifecycle,
      sessions,
      emitter,
      clock,
      ids,
      scheduler,
      taskDeadlineMs,
      operator: LOCAL_OPERATOR_ACTOR_ID,
      log,
    }),
    diagnostics,
    browserScreenshotCapture,
  };
}
