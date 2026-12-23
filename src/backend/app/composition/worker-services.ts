import { composeWorkerArtifactProjector } from "./worker/artifact-output.js";
import { createDuoCredentialStore, DuoCredentialError } from "../../storage/configuration/duo-credential-store.js";
import { DuoSetupRefusal } from "../../storage/configuration/duo-signing.js";
import { createNominatimWorkerAdapter } from "../../processing/providers/nominatim-owner.js";
import { createNominatimGeocodeAdapter } from "../../processing/providers/geocode-adapters.js";
import { RuntimeLifetimeLock } from "../../storage/admission/lifetime-lock.js";
import { runtimeProfile } from "../config/runtime-isolation.js";
import { createDurableChildRunExecutor } from "../../runtime/execution/durable-child-executor.js";
import { runQueuedSpanEvent } from "../../runs/commands/run-queued-span.js";
import { withBoundRunConfigFingerprint, type WorkerSessionManager } from "../../runtime/workers/worker-sessions.js";
import { type IpcRouter } from "../../runtime/workers/worker-ipc-router.js";
import { ActorIdSchema } from "../../../rules/identity/ids.js";
import { composeRuntimePreflight } from "../preflight/runtime-admission.js";
import { claimWithPreflight } from "../preflight/worker-admission.js";
import { createRunResourcesFactory } from "./worker/run-resources.js";
import { composeWorkerOcr, createWorkerOcrModeReader } from "./worker/ocr-access.js";
import { withOperationProof } from "../../storage/configuration/credential-safe-file.js";
import { RunRecordService, workerRunLifecyclePort } from "../../runs/lifecycle/run-record-service.js";
import { workflowProjections } from "../../../workflow-kit/workflow.js";
import { createGateSourceRuntime } from "../../runtime/gates/gate-source-runtime.js";
import { createContentAddressedArtifactWriter } from "../../storage/artifacts/content-addressed-artifact-writer.js";
import { createDiagnosticCaptureService } from "../../logs/diagnostics/diagnostic-capture.js";
import { createRunBrowserScreenshotCapture, createRunDiagnosticCapture } from "../../logs/diagnostics/run-diagnostic-capture.js";
import { readAdmittedProfileIdentity, createCredentialSecretSource } from "../../runtime/settings/settings-runtime.js";
import { createTimelineEmitter } from "../../storage/events/timeline-emitter.js";
import { emitOptionalDiagnostic, type DebugEventEmitter } from "../../logs/debug-events.js";
import { createNoteTimelineWriter } from "../../storage/events/note-timeline-writer.js";
import { createTimeoutDeadlineScheduler } from "../../runtime/scheduling/timeout-deadline-scheduler.js";

import type { WorkerContext } from "./worker-startup.js";
import { TERMINAL_CLOSE_SIGNALS } from "../host/closed-terminal.js";

export function workerSessionDiagnostics(writer: DebugEventEmitter): NonNullable<Parameters<typeof createRunResourcesFactory>[0]["onDebug"]> {
  return (category, workerId, event) => {
    const emit = () => writer.emit({ category, ...event }, { kind: "worker", workerId });
    if (event.pinned) emit();
    else emitOptionalDiagnostic(emit);
  };
}

export function workerServices(context: WorkerContext) {
  const { input, machine, env, clock, ids, loggingRepository, slowOperations, debugEvents, protectedAuthority, assertCurrent,
    admission, database, logChannel, log, repoRoot, resolveSettings, execution: { descriptor, resolveDescriptor } } = context;
  slowOperations.attach(debugEvents);
  const taskNotes = createNoteTimelineWriter({ repository: loggingRepository, clock });
  const protectedSecrets = createCredentialSecretSource({ read: () => { assertCurrent(); return protectedAuthority.read(); } }, () => { const identity = readAdmittedProfileIdentity(machine, admission); assertCurrent(); return identity; });
  let emitter: ReturnType<typeof createTimelineEmitter>;
  const runRecordService = new RunRecordService({ database, clock, ids,
    resolveDescriptor,
    publishQueued: (run, publication) => {
      if (publication === undefined) throw new Error("queued run is missing its publication context");
      emitter.emit(runQueuedSpanEvent({ run, ...publication, actorId: ActorIdSchema.parse(publication.actorId) }));
    },
  });
  const childRuns = createDurableChildRunExecutor({ authority: database,
    ...(logChannel === undefined ? {} : { diagnostics: { flush: logChannel.flush, log } }),
    admission: { admitAndRelease: (context, plan) => runRecordService.admitDelegation(context, plan) },
    resolveTarget: id => {
      const target = resolveDescriptor(id);
      if (target === undefined) throw new Error("delegation-target-descriptor-unavailable");
      return target;
    },
  });
  const lifecycle = workerRunLifecyclePort(runRecordService);
  const gateSources = createGateSourceRuntime({
    database,
    lifecycle: runRecordService,
    descriptors: { resolve: resolveDescriptor },
    ports: input.gateSourcePorts ?? [],
    clock,
  });
  const duo = createDuoCredentialStore(admission, clock);
  const runtimePreflight = composeRuntimePreflight({ duo, admission, credentials: protectedAuthority, database, clock, repoRoot, isolation: input.isolation,
    descriptors: { resolve: resolveDescriptor }, descriptorSetHash: descriptor.contractFingerprint,
    protectedSecrets, environment: env,
    ...(input.preflightRunnerFactory === undefined ? {} : { runnerFactory: input.preflightRunnerFactory }) });
  const resolved = resolveSettings();
  function startTimeline() {
    const scheduler = createTimeoutDeadlineScheduler(clock);
    emitter = createTimelineEmitter({ repository: loggingRepository, clock });
    const artifacts = createContentAddressedArtifactWriter({ admission });
    return { scheduler, emitter, artifacts };
  }
  return { startTimeline, resolved, runtimePreflight, duo, lifecycle, childRuns, taskNotes, protectedSecrets, runRecordService, gateSources };
}

type Services = ReturnType<typeof workerServices>;
type Timeline = ReturnType<Services["startTimeline"]>;

export interface WorkerCustody {
  resources?: ReturnType<typeof createRunResourcesFactory>;
  closeOcr?: () => Promise<void>;
  setupRefusal?: DuoSetupRefusal | DuoCredentialError;
  removeStopListeners?: () => void;
  router?: IpcRouter;
  announcedWorkerReady: boolean;
  receivedProcessSignal: boolean;
  closureFailure?: unknown;
  readMode?: ReturnType<typeof createWorkerOcrModeReader>;
}

function diagnosticsFor(context: WorkerContext, artifacts: Timeline["artifacts"], custody: WorkerCustody) {
  const { admission, database, clock, ids, stateRoot, debugEvents, assertCurrent } = context;
  const artifactProjector = composeWorkerArtifactProjector({ admission, database, artifacts, clock });
  const diagnosticService = createDiagnosticCaptureService({
    artifacts,
    authority: database.authority,
    clock,
    ids,
  });
  const diagnostics = createRunDiagnosticCapture({ service: diagnosticService });
  const browserScreenshotCapture = createRunBrowserScreenshotCapture({ service: diagnosticService });
  const { adapter: ocr, close } = composeWorkerOcr({ profile: runtimeProfile, artifacts, clock, assertCurrent,
    readMode: async signal => custody.readMode?.(signal),
    createSubscription: factory => {
      const account = factory({ admission, stateRoot, clock });
      account.setDebugEvents(debugEvents);
      return account;
    },
  });
  custody.closeOcr = close;
  return { artifactProjector, diagnostics, browserScreenshotCapture, ocr };
}

export function bindWorkerResources(context: WorkerContext, services: Services, timeline: Timeline, custody: WorkerCustody) {
  const { input, clock, admission, database, ids, assertBrowserRoot, assertCurrent, workerId, browserHost, debugEvents, env, execution: { systems } } = context;
  const { runtimePreflight, runRecordService, duo, protectedSecrets, resolved } = services;
  const { scheduler, artifacts } = timeline;
  const { artifactProjector, diagnostics, browserScreenshotCapture, ocr } = diagnosticsFor(context, artifacts, custody);
  const workerNominatim = input.lifetimeLock instanceof RuntimeLifetimeLock ? undefined : createNominatimWorkerAdapter(clock);
  custody.resources = createRunResourcesFactory({
    runReader: runRecordService, duo, ocr, nominatim: workerNominatim ?? createNominatimGeocodeAdapter({ clock }),
    preflight: runtimePreflight, admission, database, authority: database.authority, artifacts, clock, ids,
    isolation: input.isolation, protectedSecrets, scheduler, environment: env,
    browserSessionsRequired: systems.size > 0,
    assertBrowserRoot,
    onDebug: workerSessionDiagnostics(debugEvents),
    assertProfileOwner: requestedWorkerId => withOperationProof(() => {
      assertCurrent();
      if (requestedWorkerId !== workerId) throw new Error("browser-profile-worker-owner-mismatch");
      input.lifetimeLock.assertHeld();
      const slot = database.authority.workerSlots.get(workerId);
      if (slot === undefined || slot.retiredAt !== null) throw new Error("browser-profile-worker-owner-mismatch");
    }),
    ...(input.sessionFactory === undefined ? {} : {sessionFactory:input.sessionFactory}),
    ...(input.createSessionFactory === undefined ? {} : {createSessionFactory:input.createSessionFactory}),
    ...(browserHost === undefined ? {} : { browserHost }),
    ...(input.duoCeremony === undefined ? {} : {duoCeremony:input.duoCeremony})});
  const ownedResources = custody.resources;
  const baselineResources = (() => {
    try { return ownedResources.baseline(resolved.config); }
    catch (error) {
      if (error instanceof DuoSetupRefusal || error instanceof DuoCredentialError) custody.setupRefusal = error;
      throw error;
    }
  })();
  return { ...context, ...services, ...timeline, artifactProjector, diagnostics, browserScreenshotCapture, ownedResources, baselineResources, workerNominatim, custody };
}

export type WorkerRuntime = ReturnType<typeof bindWorkerResources>;

export function listenForStop({ stopController, workerId, input, custody, database }: WorkerRuntime) {
  const forwardStop = (reason: string) => (): void => {
    custody.receivedProcessSignal = true;
    stopController.abort(new Error(reason));
  };
  const signalStops = (["SIGINT", "SIGTERM", ...TERMINAL_CLOSE_SIGNALS] as const)
    .map(signal => ({ signal, stop: forwardStop(`worker ${workerId} received ${signal}`) }));
  const externalStop = input.stopSignal;
  const onExternalStop = (): void => {
    stopController.abort(externalStop?.reason instanceof Error
      ? externalStop.reason
      : new Error(`worker ${workerId} received its injected stop signal`));
  };
  if (externalStop !== undefined) {
    if (externalStop.aborted) onExternalStop();
    else externalStop.addEventListener("abort", onExternalStop, { once: true });
  }
  for (const { signal, stop } of signalStops) process.on(signal, stop);
  custody.removeStopListeners = () => {
    if (externalStop !== undefined) externalStop.removeEventListener("abort", onExternalStop);
    for (const { signal, stop } of signalStops) process.removeListener(signal, stop);
  };
  const stillHeld = database.authority.runs.listByWorker(workerId)
    .filter(({ lifecycle }) => lifecycle.state === "claimed"
      || lifecycle.state === "validating"
      || lifecycle.state === "running");
  const wedged = stillHeld[0];
  if (wedged !== undefined) {
    throw new Error(
      `worker ${workerId} cannot start: the controller has not reconciled run `
      + `${wedged.envelope.runId} (${wedged.envelope.workflow}), which is still ${wedged.lifecycle.state} `
      + "under this worker id",
    );
  }
}

export function prepareRun({ execution, ownedResources }: WorkerRuntime, sessions: WorkerSessionManager): Parameters<typeof claimWithPreflight>[0]["prepareRun"] {
  const { resolveDescriptor } = execution;
  return async (run, signal) => {
    const target = resolveDescriptor(run.envelope.workflow);
    if (target === undefined) throw new Error("worker-execution-descriptor-unavailable");
    const stores = await execution.prepareStores(target.id);
    await sessions.parkForExecution(run.envelope.workflow, stores);
    sessions.configureExecution(run.envelope.workflow, stores);
    sessions.configureRunResources(ownedResources.forRun(run));
    const contracts = new Set(workflowProjections(target).contracts.map(contract => contract.id));
    const needs = stores.stores.flatMap(store => Object.values(store.tasks).filter(task => contracts.has(task.contract.id))
      .flatMap(task => task.impl.sessions));
    await withBoundRunConfigFingerprint(sessions, run.envelope.configFingerprint, async () => {
      const prepared = new Set<string>();
      for (const need of needs) {
        if (prepared.has(need.system)) continue;
        prepared.add(need.system);
        const instance = run.envelope.resolvedInstance?.[need.system];
        if (instance === undefined) throw new Error("preclaim-browser-instance-unavailable");
        await sessions.prepareProfile(need, instance, signal);
      }
    }, { browserMode: run.envelope.browserMode });
  };
}
