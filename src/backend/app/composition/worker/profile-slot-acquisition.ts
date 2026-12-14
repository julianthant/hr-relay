import { dirname } from "node:path";
import { appendEmergencyFault, withEmergencyTimelineWriter } from "../../../logs/emergency-faults.js";
import { createDebugEventWriter } from "../../../logs/debug-events.js";
import { captureSelectedProfileStorage } from "../../../profiles/profile-runtime.js";
import { createWorkerLogChannel } from "../../../runtime/workers/worker-child-channel.js";
import { readSettings, requireCurrentSettings, withCurrentSettings } from "../../../runtime/settings/settings-runtime.js";
import { type RuntimeAdmission } from "../../../storage/admission/admission.js";
import { createCredentialStore } from "../../../storage/configuration/credential-store.js";
import { withOperationProof } from "../../../storage/configuration/credential-safe-file.js";
import { RuntimeCustodyUncertainError } from "../../../storage/maintenance/startup-person-stores.js";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners } from "../../../storage/source-closure.js";
import { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import type { HostConfigFacts } from "../../../../models/config/host-display.js";
import { WorkerIdSchema, type PositiveInt, type WorkerId, type WorkflowId } from "../../../../rules/identity/ids.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { resolveConfigWithProvenance } from "../../config/resolve.js";
import { assertProfileBrowserRoot } from "../profile-credential-inventory.js";
import { createSlowOperationEvents } from "../storage-compose.js";

export type WorkerAuthorityOpener = (
  options: Readonly<{ path: string; busyTimeoutMs: number; migrationOwner: string }>,
  clock: Clock,
  slowOperation: ReturnType<typeof createSlowOperationEvents>["hook"],
) => AuthorityDatabase;

type SelectedProfileStorage = ReturnType<typeof captureSelectedProfileStorage>;
type ProtectedAuthority = ReturnType<typeof createCredentialStore>;

type WorkerStartup = Readonly<{ clock: Clock; build: string; hostFacts: HostConfigFacts }>;

interface WorkerProfileSlotRequest<S extends WorkerStartup = WorkerStartup> {
  readonly machine: RuntimeAdmission;
  readonly workflowId: WorkflowId;
  readonly poolIndex: PositiveInt;
  readonly launch: Readonly<{ workerId: WorkerId; ordinal: PositiveInt; profileId: string; sessionGeneration: number }> | undefined;
  readonly readStartup: () => S;
  readonly injected: Readonly<{ openDatabase?: WorkerAuthorityOpener }>;
  readonly closeDatabase: (database: AuthorityDatabase) => void;
  readonly onChannelFailure: (error: unknown) => void;
}

interface SlotBinding {
  readonly request: WorkerProfileSlotRequest;
  readonly selected: SelectedProfileStorage;
  readonly clock: Clock;
  readonly build: string;
  readonly admission: RuntimeAdmission;
  readonly protectedAuthority: ProtectedAuthority;
  readonly stateRoot: string;
  readonly authorityPath: string;
  readonly assertCurrent: () => void;
  readonly slowOperations: ReturnType<typeof createSlowOperationEvents>;
}

export function acquireWorkerProfileSlot<S extends WorkerStartup>(request: WorkerProfileSlotRequest<S>) {
  const { machine } = request;
  const selected = captureSelectedProfileStorage(machine);
  const startup = request.readStartup();
  const { clock, build, hostFacts } = startup;
  const stateRoot = dirname(selected.authorityPath);
  const authorityPath = selected.authorityPath;
  const { admission, protectedAuthority } = issueProfileAdmission(machine, selected, stateRoot);
  const assertCurrent = (): void => withOperationProof(() => admission.assertProfileRuntime());
  const assertBrowserRoot = (root: string): void => { assertCurrent(); assertProfileBrowserRoot(admission, root); };
  const slowOperations = createSlowOperationEvents("worker", clock);
  const bound = bindWorkerSlot({ request, selected, clock, build, admission, protectedAuthority, stateRoot, authorityPath, assertCurrent, slowOperations });
  const resolveSettings = () => resolveProfileSettings({ database: bound.database, admission, clock, assertBrowserRoot }, hostFacts);
  return { startup, selected, stateRoot, admission, protectedAuthority, assertCurrent, assertBrowserRoot, slowOperations, resolveSettings, ...bound };
}

function resolveProfileSettings(profile: Readonly<{ database: AuthorityDatabase; admission: RuntimeAdmission; clock: Clock;
  assertBrowserRoot: (root: string) => void }>, hostFacts: HostConfigFacts) {
  const { database, admission, clock } = profile;
  const persistedSettings = database.withAuthorityTransaction((repositories) =>
    readSettings(repositories));
  const resolved = resolveConfigWithProvenance(persistedSettings.settings, hostFacts, clock,
    { stateRoot: admission.stateRoot, artifactRoot: admission.artifactRoot });
  profile.assertBrowserRoot(resolved.config.paths.browserProfileRoot);
  const settingsExpectation = Object.freeze({
    revision: persistedSettings.revision,
    settingsFingerprint: persistedSettings.settingsFingerprint,
  });
  database.withAuthorityTransaction((repositories) =>
    withCurrentSettings(repositories, settingsExpectation, () => {
      requireCurrentSettings(persistedSettings, repositories);
      return repositories.runtimeConfig.requireActive({
        settingsRevision: persistedSettings.revision,
        settingsFingerprint: persistedSettings.settingsFingerprint,
        configFingerprint: resolved.fingerprint,
      });
    }));
  return resolved;
}

function issueProfileAdmission(machine: RuntimeAdmission, selected: SelectedProfileStorage, stateRoot: string) {
  let issued: RuntimeAdmission | undefined;
  let protectedAuthority: ProtectedAuthority;
  try {
    selected.assertCurrent();
    issued = machine.profiles.admitProfile(selected.profileId);
    selected.assertCurrent();
    protectedAuthority = createCredentialStore({ admission: issued, stateRoot });
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) {
      machine.retainSourceClosure(error); issued?.retainSourceClosure(error);
      if (issued !== undefined) retainUnprovedSourceOwners(error, { admission: issued });
      throw new RuntimeCustodyUncertainError([error]);
    }
    try { issued?.release(); }
    catch (closeError) { throw new RuntimeCustodyUncertainError([error, closeError]); }
    throw error;
  }
  return { admission: issued, protectedAuthority };
}

function bindWorkerSlot(binding: SlotBinding) {
  const { request, selected, clock, build, admission, assertCurrent, stateRoot } = binding;
  const { machine, launch } = request;
  let opened: AuthorityDatabase | undefined;
  try {
    assertCurrent();
    admission.checks.assertAuthorityDatabase(binding.authorityPath);
    opened = openWorkerAuthority(binding);
    const database = opened;
    if (launch !== undefined && (launch.profileId !== selected.profileId || launch.sessionGeneration !== machine.readProfileRegistry().sessionGeneration)) {
      throw new Error("worker-launch-profile-changed");
    }
    const workerId = readWorkerSlot(database, request, assertCurrent);
    const stopController = new AbortController();
    const logChannel = launch === undefined ? undefined : createWorkerLogChannel(error => {
      request.onChannelFailure(error);
      stopController.abort(error);
    });
    const loggingRepository = withEmergencyTimelineWriter(database.authority.timelineEvents, { stateRoot, clock, build });
    const debugEvents = logChannel === undefined ? createDebugEventWriter({ repository: loggingRepository, clock, build }) : createDebugEventWriter({ enqueue: logChannel.appendRuntimeDebug, clock, build });
    const removeLogPublisher = logChannel === undefined ? undefined : database.bindLogPublisher(logChannel.publish);
    return { database, workerId, stopController, logChannel, loggingRepository, debugEvents, removeLogPublisher };
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) {
      admission.retainSourceClosure(error); machine.retainSourceClosure(error);
      retainUnprovedSourceOwners(error, { admission: { admission, machine }, database: opened });
      throw new RuntimeCustodyUncertainError([error]);
    }
    try { if (opened !== undefined) request.closeDatabase(opened); }
    catch (closeError) { throw new RuntimeCustodyUncertainError([error, closeError]); }
    try { admission.release(); }
    catch (releaseError) { throw new RuntimeCustodyUncertainError([error, releaseError]); }
    throw error;
  }
}

function openWorkerAuthority(binding: SlotBinding): AuthorityDatabase {
  const { clock, build, admission, protectedAuthority, slowOperations, stateRoot } = binding;
  try {
    return (binding.request.injected.openDatabase ?? ((options, openClock) => AuthorityDatabase.open(admission, options,
      { clock: openClock, credentials: protectedAuthority, slowOperation: slowOperations.hook })))(
      { path: binding.authorityPath, busyTimeoutMs: 5000, migrationOwner: "rebuild-worker" }, clock, slowOperations.hook);
  } catch (error) {
    appendEmergencyFault({ stateRoot, build, area: "worker-startup", reason: "database-unavailable",
      code: "DATABASE_WRITER_UNAVAILABLE", now: clock.now() });
    throw error;
  }
}

function readWorkerSlot(database: AuthorityDatabase, request: WorkerProfileSlotRequest, assertCurrent: () => void): WorkerId {
  const { launch, workflowId, poolIndex } = request;
  return database.withAuthorityTransaction(repositories => {
    assertCurrent();
    readSettings(repositories);
    const slot = launch === undefined ? repositories.workerSlots.active(workflowId).find(candidate => candidate.poolIndex === poolIndex)
      : repositories.workerSlots.get(launch.workerId);
    if (slot === undefined || slot.retiredAt !== null || slot.workflow !== workflowId || slot.poolIndex !== poolIndex
      || launch !== undefined && slot.ordinal !== launch.ordinal) throw new Error("worker-slot-unavailable");
    return WorkerIdSchema.parse(slot.workerId);
  });
}
