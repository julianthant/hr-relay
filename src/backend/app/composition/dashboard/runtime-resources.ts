import { readFileSync } from "node:fs";
import { join } from "node:path";
import { yieldToTimersAndRequests } from "./startup-turn.js";
import { hostConfigFacts } from "../../../../models/config/host-display.js";
import { assertNoMigratedEnvironmentKeys, hostAwareResolutionEnvironment } from "../../../../models/config/secrets.js";
import { type AssistantModelPreferenceView } from '../../../../models/dashboard/assistant.js';
import type { TimelineRepository } from "../../../../models/events/timeline.js";
import { BackupServiceStateSchema, type BackupServiceState } from "../../../../models/storage/storage-status.js";
import { systemIdFactory } from "../../../../rules/identity/identifiers.js";
import { systemClock } from "../../../../rules/time/clock.js";
import type { AnyWorkflowDescriptor } from "../../../../workflow-kit/workflow.js";
import { createDebugEventWriter, type DebugEventEmitter } from "../../../logs/debug-events.js";
import { composeLoopDelayMonitor, type LoopDelayMonitor } from "../../../logs/loop-delay.js";
import { appendEmergencyFault, withEmergencyTimelineWriter } from "../../../logs/emergency-faults.js";
import { importAvailableBootDiagnostics } from "../../../storage/events/local-debug-log.js";
import { startLogWriter, type LogWriter } from "../../../storage/events/log-writer.js";
import type { RunRecordService } from "../../../runs/lifecycle/run-record-service.js";
import { backendEntry } from "../../host/backend-entry.js";
import { requireRuntimeAdmission } from "../../../storage/admission/admission-identity.js";
import type { RuntimeAdmission } from "../../../storage/admission/admission.js";
import { AuthoritySourceClosureUnprovedError } from "../../../storage/source-closure.js";
import { type StaticBundle } from "../../../transports/http/static-bundle.js";
import { probePrimaryDisplay } from "../../host/primary-display.js";
import type { createDashboardPreflight } from "../../preflight/dashboard-runners.js";
import { type RuntimePreflight } from "../../preflight/runtime-admission.js";
import type { descriptorSetHash } from "../../registries/workflow-registry.js";
import { type composeSelectedProfileStorage } from "../profile-runtime.js";
import { RuntimeCustodyUncertainError } from "../../../storage/maintenance/startup-person-stores.js";
import { createTrustNotifications } from "./notifications.js";
import { PackageVersionSchema } from "./package-version.js";
import { type DashboardComposeInput, type StartupCleanup, type StartupCustody } from "./runtime-contracts.js";
import type { composeSettings } from "./settings.js";
import { createDashboardReadHost, ReadLaneStartError, type DashboardReadLanes } from "../../../storage/sqlite/dashboard-read-host.js";
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import { DashboardFrontendModeSchema } from "../../../../models/config/define-runtime-isolation.js";
import { assertDisposableReplayWorkspace } from "./disposable-replay.js";
import { modelSelection, runtimeSettings, bindDashboardPreflight, activateConfig, startLifecycle } from "./runtime-settings.js";

export function createComposedDashboardReadHost(input: Omit<Parameters<typeof createDashboardReadHost>[0], "entry">) {
  return createDashboardReadHost({ ...input, entry: backendEntry(new URL("./read-lane-entry.js", import.meta.url)) });
}

export function prepareDashboardEnvironment(input: DashboardComposeInput, custody: StartupCustody) {
  const requireProducerClosure = (): void => {
    if (custody.failedClosures.length > 0) throw new RuntimeCustodyUncertainError(custody.failedClosures);
  };
  const requiredClosure = (close: StartupCleanup): StartupCleanup => async () => {
    try { await close(); }
    catch (error) { custody.failedClosures.push(error); throw new RuntimeCustodyUncertainError([error]); }
  };
  const env = input.env ?? hostAwareResolutionEnvironment(probePrimaryDisplay);
  assertNoMigratedEnvironmentKeys(env);
  const clock = input.clock ?? systemClock;
  const ids = input.ids ?? systemIdFactory;
  const repoRoot = input.repoRoot ?? process.cwd();
  const machineAdmission = requireRuntimeAdmission(input.admission);
  if (machineAdmission.lifetime !== input.lifetimeLock) throw new Error("runtime-lifetime-admission-mismatch");
  const installation = machineAdmission.readInstallationContext(); if (installation === undefined) throw new Error("profile-application-installation-required");
  const replayWorkspace = input.copySignin?.skipQueuedRestore ? assertDisposableReplayWorkspace(installation.workspace) : undefined;
  const profile = input.profile; if (profile === undefined) throw new Error("PROFILE_AUTHORITY_UNAVAILABLE");
  profile.runtime.storage.assertMachineOwner(machineAdmission);
  profile.runtime.storage.assertCurrent(profile.token);
  const assertCurrent = () => profile.runtime.storage.assertCurrent(profile.token);
  const selected = machineAdmission.readProfileRegistry().activeProfileId;
  if (selected === null) throw new Error("PROFILE_AUTHORITY_UNAVAILABLE");
  const stateRoot = join(machineAdmission.stateRoot, "profiles", selected);
  const artifactRoot = join(stateRoot, "artifacts");
  const runtimeStoragePair = Object.freeze({ stateRoot, artifactRoot });
  const appVersion = PackageVersionSchema.parse(
    JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")),
  ).version;
  const frontend = DashboardFrontendModeSchema.default("vite-dev").parse(input.frontend);
  return { requireProducerClosure, requiredClosure, env, clock, ids, repoRoot, machineAdmission, profile, assertCurrent, selected, stateRoot, artifactRoot, runtimeStoragePair, appVersion, frontend, replayWorkspace };
}

type DashboardEnvironment = ReturnType<typeof prepareDashboardEnvironment>;
type DashboardProfileContext = ReturnType<typeof composeSelectedProfileStorage>;
type TrustNotifications = ReturnType<typeof createTrustNotifications>;
type DashboardPreflight = ReturnType<typeof createDashboardPreflight>;

export interface DashboardRuntimeResources extends Pick<DashboardEnvironment,
  "requireProducerClosure" | "requiredClosure" | "env" | "clock" | "ids" | "repoRoot" | "machineAdmission" | "profile"
  | "assertCurrent" | "selected" | "stateRoot" | "artifactRoot" | "appVersion" | "frontend"> {
  staticBundle: StaticBundle | undefined;
  context: DashboardProfileContext;
  database: AuthorityDatabase;
  admission: RuntimeAdmission;
  readLanes: DashboardReadLanes;
  logWriter: LogWriter;
  stopLogWriter: () => Promise<void>;
  bootImport: Promise<void>;
  settingsProcesses: ReturnType<NonNullable<DashboardComposeInput["profileSettingsProcesses"]>> | undefined;
  chatGptAccount: DashboardProfileContext["account"];
  selectedModelProfileId: string;
  selectedModelEpoch: number;
  assertSelectedModelContext: () => true;
  captureSelectedModel: () => { view: AssistantModelPreferenceView; assertPreferenceCurrent: () => true };
  resolved: ReturnType<DashboardProfileContext["resolveSettings"]>;
  protectedSettingsAuthority: DashboardProfileContext["credentials"];
  protectedSecrets: { read: () => ReturnType<DashboardProfileContext["protectedSecrets"]["read"]> };
  settingsBoundary: ReturnType<typeof composeSettings>;
  configSnapshotId: string;
  backupDirectory: string;
  backupServiceState: BackupServiceState;
  loggingRepository: TimelineRepository;
  debugEvents: DebugEventEmitter<Promise<void>>;
  loopDelayMonitor: LoopDelayMonitor;
  descriptors: { resolve: (workflowId: string) => AnyWorkflowDescriptor };
  setHash: ReturnType<typeof descriptorSetHash>;
  runtimePreflight: RuntimePreflight;
  lifecycle: RunRecordService;
  backfillGapNotifier: TrustNotifications["backfillGapNotifier"];
  notificationInbox: TrustNotifications["inbox"];
  notificationObserver: TrustNotifications["observer"];
  dashboardPreflightRunners: DashboardPreflight["runners"];
  preflightAuthority: DashboardPreflight["authority"];
}

type Startup = {
  input: DashboardComposeInput; startupCleanups: StartupCleanup[]; custody: StartupCustody;
  environment: DashboardEnvironment; staticBundle: StaticBundle | undefined; wakeForWork: (workflowId: string) => void;
};

function profileCustody({ environment, startupCleanups, custody }: Startup) {
  const { requireProducerClosure, profile } = environment;
  let databaseClosed = true;
  startupCleanups.push(() => {
    requireProducerClosure();
    if (!databaseClosed || !custody.transportClosed) {
      throw new RuntimeCustodyUncertainError([new Error("dashboard authority closure is unproved")]);
    }
  });
  const open = async () => {
    try { return await profile.runtime.storage.prepareSelectedContext(profile.token); }
    catch (error) { if (error instanceof RuntimeCustodyUncertainError) databaseClosed = false; throw error; }
  };
  const retain = (admission: RuntimeAdmission) => {
    custody.revoke = () => profile.runtime.logout.beginClose("shutdown");
    databaseClosed = false;
    const prepareRuntimeClosure = (): Promise<void> => {
      profile.runtime.logout.beginClose("shutdown");
      return profile.runtime.logout.awaitClosurePreparation(admission.profileBinding.profileId);
    };
    startupCleanups.push(async () => {
      requireProducerClosure();
      if (!custody.transportClosed) throw new RuntimeCustodyUncertainError([new Error("dashboard HTTP closure is unproved")]);
      await prepareRuntimeClosure();
      await custody.closeWorkerControl?.();
      await profile.runtime.logout.close();
      databaseClosed = true;
    });
  };
  return { open, retain };
}

function startReaders({ input, environment, startupCleanups, custody }: Startup, context: DashboardProfileContext, statePath: string) {
  const { stateRoot, appVersion, clock, requiredClosure } = environment;
  const { database, admission } = context;
  const logWriter = startLogWriter({ statePath, root: stateRoot, onFault: () => {
    try { appendEmergencyFault({ stateRoot, build: appVersion, now: clock.now(),
      code: "LOG_WRITER_FAILED", area: "log-writer", reason: "database-unavailable" }); }
    catch { input.workerProcess?.faultSink?.(JSON.stringify({ code: "LOG_WRITER_FAILED", reason: "boot-log-unavailable" })); }
  } });
  const unbindLogPublisher = database.bindLogPublisher(logWriter.publish, "writer-thread");
  const stopLogWriter = () => { unbindLogPublisher(); return logWriter.close(); };
  startupCleanups.push(() => stopLogWriter().catch((error: unknown) => { if (error instanceof AuthoritySourceClosureUnprovedError) custody.failedClosures.push(error); throw error; }));
  const readLanes = (() => {
    try { return createComposedDashboardReadHost({ admission, database, clock, lanes: ["navigation", "model"] }); }
    catch (error) {
      if (error instanceof ReadLaneStartError) startupCleanups.push(requiredClosure(() => error.exited));
      throw error;
    }
  })();
  startupCleanups.push(requiredClosure(() => readLanes.close()));
  database.custody.sweepOrdinaryDiagnostics(clock.now().toISOString());
  return { logWriter, stopLogWriter, readLanes };
}

function startDiagnostics({ input, environment, startupCleanups }: Startup, context: DashboardProfileContext, logWriter: LogWriter) {
  const { stateRoot, machineAdmission, clock, appVersion, frontend } = environment;
  const { database, account: chatGptAccount } = context;
  const backupDirectory = join(stateRoot, "backups", "authority");
  const backupServiceState: BackupServiceState = BackupServiceStateSchema.parse({
    state: "never-run",
    reason: "verified backups run hourly while the dashboard is open and after clean shutdown; one in-session backup and the last three shutdown backups are retained",
  });
  const loggingRepository = withEmergencyTimelineWriter(database.authority.timelineEvents, { stateRoot, clock, build: appVersion });
  const bootImport = (async () => {
    await Promise.all([importAvailableBootDiagnostics(stateRoot, logWriter.appendDebug), logWriter.flush()]);
    await Promise.all([importAvailableBootDiagnostics(machineAdmission.stateRoot, logWriter.appendDebug), logWriter.flush()]);
  })();
  void bootImport.catch(() => {});
  const debugEvents = createDebugEventWriter({ enqueue: logWriter.appendDebug, clock, build: appVersion, development: frontend === "vite-dev" });
  context.attachSlowOperations(debugEvents);
  context.sessionBackups.start(debugEvents);
  startupCleanups.push(() => context.sessionBackups.requestCancellation());
  const loopDelayMonitor = composeLoopDelayMonitor(input.loopDelay, { clock, debugEvents });
  startupCleanups.push(() => loopDelayMonitor.stop());
  chatGptAccount.setDebugEvents(debugEvents);
  return { backupDirectory, backupServiceState, loggingRepository, bootImport, debugEvents, loopDelayMonitor };
}

export async function prepareDashboardRuntime(startup: Startup): Promise<DashboardRuntimeResources> {
  const { input, environment, startupCleanups, staticBundle } = startup;
  const { env, clock, ids, stateRoot, requiredClosure } = environment;
  const hostFacts = hostConfigFacts(env);
  const custody = profileCustody(startup);
  const context = await custody.open();
  const { database, admission, account: chatGptAccount } = context;
  const models = modelSelection(environment, context);
  custody.retain(admission);
  await yieldToTimersAndRequests();
  const statePath = join(stateRoot, "state.db");
  admission.checks.assertAuthorityDatabase(statePath);
  await database.history.prepareDashboardHistory();
  await yieldToTimersAndRequests();
  const readers = startReaders(startup, context, statePath);
  const { logWriter, readLanes } = readers;
  const settings = runtimeSettings({ input, startupCleanups, environment, context, hostFacts, readLanes });
  const configSnapshotId = activateConfig(environment, database, settings);
  const diagnostics = startDiagnostics(startup, context, logWriter);
  const runs = startLifecycle(startup, context, diagnostics, settings.protectedSecrets);
  const { lifecycle, setHash } = runs;
  const { backfillGapNotifier, inbox: notificationInbox, observer: notificationObserver } = createTrustNotifications({
    admission, database, clock, ids, reader: lifecycle, readLanes, stateRoot, sampleLogWriterState: logWriter.sampleStateVersion,
  });
  startupCleanups.push(requiredClosure(() => notificationObserver.stop()));
  const preflight = bindDashboardPreflight(input, environment, context, { resolved: settings.resolved, backupDirectory: diagnostics.backupDirectory, setHash });
  const { persistedSettings: _persisted, ...bindings } = settings;
  const { runtimeStoragePair: _pair, replayWorkspace: _replay, ...base } = environment;
  return { ...base, staticBundle, context, database, admission, chatGptAccount, ...models, ...readers, ...bindings,
    configSnapshotId, ...diagnostics, ...runs, backfillGapNotifier, notificationInbox, notificationObserver, ...preflight };
}
