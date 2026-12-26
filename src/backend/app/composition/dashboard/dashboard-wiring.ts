import { randomUUID } from "node:crypto";
import { yieldToTimersAndRequests } from "./startup-turn.js";
import { emitFaultWithCauses } from "../../../logs/debug-events.js";
import { join } from "node:path";
import type { ClearRunHistoryRequest } from "../../../../models/dashboard/run-history.js";
import { parseDashboardWorkflowSources } from "../../../../models/config/dashboard-workflow-sources.js";
import { WorkerSetupRefusedError, type WorkerMemberView } from "../../../runtime/workers/worker-pool.js";
import { WorkerIdSchema } from "../../../../rules/identity/ids.js";
import { createCopyAssistantAccess } from "../../../accounts/assistant-api-key-account.js";
import { ProfileSessionRefusedError } from "../../../profiles/profile-errors.js";
import { RunWorkerStartupError } from "../../../runs/commands/run-worker-capacity.js";
import { RunRecordService } from "../../../runs/lifecycle/run-record-service.js";
import { createRunHistoryService } from "../../../runs/commands/run-history-service.js";
import { readAdmittedProfileIdentity } from "../../../runtime/settings/settings-runtime.js";
import { createServerVerifiedArtifactReader } from "../../../storage/artifacts/server-verified-artifact-reader.js";
import { createTransactionHistory } from "../../../storage/sqlite/transaction-history.js";
import { openStaticBundle } from "../../../transports/http/static-bundle.js";
import { recordStreamLoggingFault } from "../../../transports/http/subscriptions/stream-read-diagnostics.js";
import { DESCRIPTORS } from "../../registries/workflow-registry.js";
import { runtimeProfile } from "../../config/runtime-isolation.js";
import { RuntimeCustodyUncertainError } from "../../../storage/maintenance/startup-person-stores.js";

import { composeActivity } from "./activity.js";
import { composeDashboardReads } from "./dashboard-reads.js";
import { composeModelPublications } from "./notification-wiring.js";
import type { DashboardRuntime, DashboardComposeInput, StartupCleanup, StartupCustody } from "./runtime-contracts.js";
import { prepareDashboardEnvironment, prepareDashboardRuntime, type DashboardRuntimeResources } from "./runtime-resources.js";
import { panelCoverageKey } from "./run-detail.js";
import { composeShell } from "./shell.js";
import { composeDashboardShutdown } from "./shutdown-custody.js";
import { composeDashboardTimeline } from "./timeline.js";
import { foldOnlyTimeline, openMainThreadTimelineLog } from "./timeline-log-views.js";
import { supervisorFaultMessage } from "./supervisor-fault.js";
import { composeWriteSafety } from "./write-safety.js";
import { readCommittedRunNotes, readRunPanel } from "../../../runs/queries/run-detail.js";
import { failureStatus } from "../../../transports/http/routes/failure-status.js";
import configuredWorkflowSources from "../../../../../config/dashboard-workflow-sources.json" with { type: 'json' };
import { superviseDashboard, bindSupervisor, prepareArtifacts, type SupervisedDashboard } from "./dashboard-supervisor.js";
import { dashboardCommands } from "./dashboard-commands.js";
import { dashboardServices, type DashboardServices } from "./dashboard-services.js";
import { dashboardApp, recoverWatches, listen, observeDashboard } from "./dashboard-http.js";

type Sources = ReturnType<typeof parseDashboardWorkflowSources>;
type Startup = DashboardRuntimeResources & { input: DashboardComposeInput; startupCleanups: StartupCleanup[]; custody: StartupCustody; workflowSources: Sources };

function initialReads(ctx: Startup) {
  const { chatGptAccount, context, assertSelectedModelContext, clock, custody, database, lifecycle, ids, descriptors, readLanes, stateRoot, appVersion, setHash, admission } = ctx;
  const subscriptionAccount = { ...chatGptAccount, ...context.accountAuthority };
  const assistantAccess = createCopyAssistantAccess(runtimeProfile, assertSelectedModelContext, subscriptionAccount,
    { clock, retainOcrClosure: error => { custody.failedClosures.push(error); } });
  const ocrAccount = assistantAccess?.ocrAccount(chatGptAccount) ?? chatGptAccount;
  const history = database.history.dashboardHistory();
  const workerState: { snapshotWorkers(): readonly WorkerMemberView[]; startupPending: (workflowId: string) => boolean } = {
    snapshotWorkers: () => [], startupPending: () => false,
  };
  const reader = history === database ? lifecycle : new RunRecordService({ database: history, clock, ids,
    publishQueued: () => { throw new Error("isolated-history-read-only"); }, resolveDescriptor: descriptors.resolve });
  const ledger = createTransactionHistory(history.authority);
  const { activity, activityPopulation, reports, readActivityDocument } = composeActivity({ database: history, clock, descriptors, ledger, readLanes, readLogTiming: true });
  const { samples, projection, workerMembers, notificationReads } = composeDashboardReads({ database, history, reader, ledger, reports, clock, stateRoot,
    appVersion, setHash, binding: admission.profileBinding, readLanes, timeline: foldOnlyTimeline(history.authority.timelineEvents),
    snapshotWorkers: () => workerState.snapshotWorkers(), startupPending: id => workerState.startupPending(id) });
  return { subscriptionAccount, assistantAccess, ocrAccount, history, reader, activity, activityPopulation, reports, readActivityDocument, samples, projection, workerMembers, notificationReads, workerState };
}

type Reads = Startup & ReturnType<typeof initialReads>;

function historyCommands(ctx: Reads) {
  const { database, lifecycle, assertCurrent, projection, admission, context, profile } = ctx;
  const runHistory = createRunHistoryService({ database, lifecycle, afterClear: () => { assertCurrent(); projection.rebuildFromAuthority(); projection.rebuildFromTimeline(); } });
  const confirmedHistoryCommand = (request: ClearRunHistoryRequest) => {
    if (request.target.profileId !== admission.profileBinding.profileId || request.target.epoch !== context.profileEpoch) {
      throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
    }
    assertCurrent();
    if (profile.runtime.storage.selectedContext(profile.token) !== context) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
    context.assertCurrent();
    return { commandId: request.commandId };
  };
  return { runHistory, confirmedHistoryCommand };
}

function faultReports(ctx: Startup) {
  const { debugEvents, input } = ctx;
  const reportSupervisorFault = (error: Error, origin?: Readonly<{ workerId: string; pid?: number }>): void => {
    if (error instanceof RunWorkerStartupError && error.cause instanceof WorkerSetupRefusedError) return;
    if (error instanceof WorkerSetupRefusedError) {
      const event = { category: "worker", area: "supervisor", phase: "failed", correlationId: randomUUID(),
        code: error.code, message: error.message, reason: "setup-refused" };
      void debugEvents.emit(event, origin === undefined ? undefined : { kind: "worker", workerId: WorkerIdSchema.parse(origin.workerId) });
      input.workerProcess?.faultSink?.(JSON.stringify(event));
      return;
    }
    const message = supervisorFaultMessage(error, origin);
    emitFaultWithCauses(debugEvents, input.workerProcess?.faultSink, error, { category: "worker", area: "supervisor", code: "WORKER_SUPERVISOR_FAILED",
      reason: error instanceof RuntimeCustodyUncertainError ? "custody-unproved" : "supervisor-failed", ...(message === undefined ? {} : { message }) });
  };
  const reportDashboardTransferFault = (error: Error): void => {
    emitFaultWithCauses(debugEvents, input.workerProcess?.faultSink, error, { category: "http", area: "response-transfer", code: "DASHBOARD_TRANSFER_FAILED",
      reason: error instanceof RuntimeCustodyUncertainError ? "custody-unproved" : "transfer-failed" });
  };
  return { reportSupervisorFault, reportDashboardTransferFault };
}

export type DashboardStartup = Reads & ReturnType<typeof historyCommands> & ReturnType<typeof faultReports>;

function safety(ctx: SupervisedDashboard, artifactReader: ReturnType<typeof createServerVerifiedArtifactReader>) {
  const { admission, database, lifecycle, history, reader, stateRoot, projection, workerMembers, readLanes, logWriter, startupCleanups, requiredClosure, assertCurrent, machineAdmission } = ctx;
  const { trustReads, runDetailDeps } = composeWriteSafety({ admission, database, lifecycle, history, reader, stateRoot, projection, workerMembers, artifactReader, readLanes,
    waitForRunLogs: logWriter.waitForRunLogs,
    timeline: openMainThreadTimelineLog(history.authority.timelineEvents, stateRoot, admission.profileBinding, close => startupCleanups.push(requiredClosure(close))),
    operatorName: () => {
      assertCurrent();
      const row = machineAdmission.readProfileRegistry().profiles.find(person => person.profileId === admission.profileBinding.profileId);
      return row?.registration.workspace ? undefined : readAdmittedProfileIdentity(machineAdmission, admission)?.displayName;
    } });
  return { trustReads, runDetailDeps };
}

function dashboardShell(ctx: DashboardServices) {
  const { workbookLibrary, database, readLanes, projection, reports, readActivityDocument, clock, ids, artifacts, descriptors } = ctx;
  const { assertCurrent, machineAdmission, admission, appVersion, setHash, backfillGapNotifier, debugEvents, stateRoot, resolved } = ctx;
  const { notificationInbox, notifications, notificationObserver, runDetailDeps, logWriter } = ctx;
  const { settingsBoundary, settingsChanges, preflightAuthority, startupCleanups, requiredClosure } = ctx;
  const shell = composeShell({ workbookCompatibility: workflows => workbookLibrary.compatibility(workflows), database, readLanes, projection, activity: reports, readActivityDocument, clock, ids, artifacts, descriptors,
    actorLabel: () => {
      assertCurrent();
      const person = machineAdmission.readProfileRegistry().profiles.find(row => row.profileId === admission.profileBinding.profileId);
      if (person === undefined) throw new Error("PROFILE_AUTHORITY_UNAVAILABLE");
      return person.registration.workspace ? resolved.config.actor.label : `${person.firstName} ${person.lastName}`;
    },
    onFirstSnapshotSent: () => readLanes.warmRunViews?.(),
    appVersion, descriptorSetHash: setHash, backfillGaps: backfillGapNotifier, readDiagnostics: { writer: debugEvents,
      onLoggingFault: fault => recordStreamLoggingFault({ ...fault, stateRoot, build: appVersion, now: clock.now() }) },
    notificationPublications: composeModelPublications({ notificationInbox, clock, readLanes }),
    notificationList: notifications.streamList,
    notificationStatus: { read: () => notifications.status(), onChange: listener => notificationObserver.onStatusChange(listener) },
    runPanels: { read: (runId, signal) => readRunPanel(runDetailDeps, runId, signal), describeRefusal: failureStatus,
      coverageKey: () => panelCoverageKey(database, logWriter, runDetailDeps, readLanes.model),
      committedNotes: {
        subscribe: listener => logWriter.onTimelineCommitted(notes => {
          try { listener(notes); }
          catch (error) { projection.backgroundReadFailed(error); }
        }),
        project: (runId, records) => readCommittedRunNotes(runDetailDeps, runId, records),
      },
    },
    assistantChanges: ctx.composedAssistant.changes,
    settings: { read: settingsBoundary.editable, onChange: listener => {
      settingsChanges.add(listener);
      const stop = settingsBoundary.onChange(listener);
      return () => { settingsChanges.delete(listener); stop(); };
    } },
    preflightReport: () => preflightAuthority.readLatest(),
  });
  const { hub } = shell;
  startupCleanups.push(requiredClosure(() => hub.close()));
  return shell;
}

async function launchDashboard(ctx: DashboardServices, shell: ReturnType<typeof composeShell>, timeline: Pick<Awaited<ReturnType<typeof composeDashboardTimeline>>,
  "noteWriter" | "stopTimeline" | "diagnosticRetentionTimer"> & { onResponseFinished: () => void }, assemble: () => ReturnType<typeof dashboardApp>) {
  const { preflightAuthority, assertCurrent, input, profile, selected, requireProducerClosure, notificationObserver, loopDelayMonitor, shutdownRequested, readLanes, settingsProcesses, stopLogWriter, workers, composedAssistant, custody, bootImport } = ctx;
  const { hub } = shell;
  const { noteWriter, stopTimeline, diagnosticRetentionTimer } = timeline;
  const initialPreflight = await preflightAuthority.refresh(new AbortController().signal);
  await bootImport;
  assertCurrent();
  input.onInitialPreflight?.(initialPreflight);
  const mounted = { ...ctx, shell, ...assemble() };
  const reconcileWatches = recoverWatches(mounted);
  const server = await listen(mounted, timeline.onResponseFinished);
  const { gateParkTimer, historyTimer, watchTimer } = observeDashboard(mounted, reconcileWatches);
  return composeDashboardShutdown({ profile, selected, requireProducerClosure, notificationObserver, loopDelayMonitor, shutdownRequested, noteWriter, stopTimeline, stopAssistant: composedAssistant.assistant.closeQueuedTurns, readLanes, settingsProcesses, diagnosticRetentionTimer, hub, stopLogWriter, stopWorkerControl: ctx.stopWorkerControl, takeWorkerStopFailures: workers.pool.takeShutdownStopFailures, server, gateParkTimer, historyTimer, watchTimer, custody });
}
export async function composeDashboardRuntimeStartup(input: DashboardComposeInput, startupCleanups: StartupCleanup[], custody: StartupCustody): Promise<DashboardRuntime> {
  const workflowSources = parseDashboardWorkflowSources(configuredWorkflowSources, workflowId => DESCRIPTORS.some(descriptor => descriptor.id === workflowId && descriptor.surfaces.inputRun?.assistantOnly === true));
  const environment = prepareDashboardEnvironment(input, custody);
  const { repoRoot, frontend } = environment;
  const staticBundle = frontend === "built-bundle"
    ? await openStaticBundle(join(repoRoot, "dist", "dashboard"), repoRoot)
    : undefined;
  await yieldToTimersAndRequests();
  let wakeForWork: (workflowId: string) => void = () => undefined;
  const resources = await prepareDashboardRuntime({ input, startupCleanups, custody, environment, staticBundle, wakeForWork: workflowId => wakeForWork(workflowId) });
  const { database, clock, loggingRepository, admission, readLanes, logWriter, lifecycle, debugEvents } = resources;
  await yieldToTimersAndRequests();
  const startup = { ...resources, input, startupCleanups, custody, workflowSources };
  const reads = { ...startup, ...initialReads(startup) };
  const { projection, workerState } = reads;
  await yieldToTimersAndRequests();
  const history = historyCommands(reads);
  const firstResponse = Promise.withResolvers<void>();
  const { noteWriter, stopTimeline, diagnosticRetentionTimer } = await composeDashboardTimeline({ database, clock, loggingRepository, projection,
    startupCleanups, admission, readLanes, logs: logWriter, lifecycle, debugEvents, firstResponse: firstResponse.promise });
  await yieldToTimersAndRequests();
  const prepared = { ...reads, ...history, ...faultReports(startup) };
  const supervisor = superviseDashboard(prepared, commandId => services.composedAssistant.assertEffect(commandId));
  const supervised = { ...prepared, ...supervisor };
  workerState.snapshotWorkers = () => supervisor.workers.pool.snapshot();
  wakeForWork = supervisor.workers.pool.wakeForWork;
  const control = bindSupervisor(supervised);
  const preparedArtifacts = prepareArtifacts(supervised);
  const { artifacts } = preparedArtifacts;
  await artifacts.ready;
  const artifactReader = createServerVerifiedArtifactReader({ admission });
  await artifactReader.ready;
  const ready = { ...supervised, ...control, ...preparedArtifacts, artifactReader, ...safety(supervised, artifactReader) };
  const commands = dashboardCommands(ready, {
    assistant: () => services.composedAssistant, surface: () => mounted.assistantSurface,
    workbooks: () => services.workbookLibrary, ocr: () => services.ocrSources,
  });
  const configured = { ...ready, ...commands };
  const services: DashboardServices = { ...configured, ...dashboardServices(configured, () => shell.search) };
  const shell = dashboardShell(services);
  let mounted: ReturnType<typeof dashboardApp>;
  return launchDashboard(services, shell, { noteWriter, stopTimeline, diagnosticRetentionTimer, onResponseFinished: firstResponse.resolve }, () => {
    mounted = dashboardApp({ ...services, shell });
    return mounted;
  });
}
