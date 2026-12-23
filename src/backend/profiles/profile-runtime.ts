import { randomUUID } from "node:crypto";
import type { AssistantDisconnect } from "../../models/profiles/account-deletion-notice.js";
import type { CredentialStore } from "../../models/config/credential-store.js";
import type { HostConfigFacts } from "../../models/config/host-display.js";
import { ERROR_CATALOG } from "../../models/failures/error-catalog.js";
import type { ProfileBusyCounts } from "../../models/profiles/public-profile.js";
import type { WorkerPoolMember } from "../../models/run/worker-slot.js";
import type { Clock } from "../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { RunRecordService } from "../runs/lifecycle/run-record-service.js";
import { reconcileExitedWorker } from "../runs/lifecycle/startup-crash-recovery.js";
import type { WorkerPool } from "../runtime/workers/worker-pool.js";
import { requireRuntimeAdmission } from "../storage/admission/admission-identity.js";
import type { RuntimeAdmission } from "../storage/admission/admission.js";
import { RuntimeLifetimeLock } from "../storage/admission/lifetime-lock.js";
import { withOperationProof } from "../storage/configuration/credential-safe-file.js";
import { assertCredentialStoreOwner, createCredentialStore, type CredentialStoreHooks } from "../storage/configuration/credential-store.js";
import { RuntimeCustodyUncertainError, startupStandingForProfile } from "../storage/maintenance/startup-person-stores.js";
import { hasUnprovedSourceClosure } from "../storage/source-closure.js";
import type { AuthorityDatabase } from "../storage/sqlite/authority-database.js";
import { AuthorityWriterBusyError } from "../storage/sqlite/authority-errors.js";
import type { ProfileOnboardingDuoProvider } from "./onboarding-duo.js";
import { ProfileSessionRefusedError } from "./profile-errors.js";
import { activeCustodyCounts, createProfileRuntimeLogout, custodyHoldsReason, profileResourceCustodyHolds, type CountedSaves } from "./profile-runtime-logout.js";
import { createProfileSessionPorts, type ProfileIdleFence } from "./profile-session.js";
import { openSelectedAuthority, prepareSelectedContext, type OpenedSelectedAuthority, type ProfileStorageDependencies } from "./selected-context-preparation.js";
import { checkDrainCustody, drainForLogout, drainProfileWork } from "./profile-runtime-drain.js";
import { captureSelectedProfileStorage, composeSelectedProfileStorage } from "./profile-runtime-storage.js";

export type AccountDeletionCommit = (assistant: AssistantDisconnect) => (settled: AssistantDisconnect) => void;

export { captureSelectedProfileStorage, composeSelectedProfileStorage };

interface ProfileRuntimeDependencies extends ProfileStorageDependencies {
  readonly composeProfileClosureInventory: (input: Readonly<{
    admission: RuntimeAdmission;
    database: AuthorityDatabase;
    hostFacts: HostConfigFacts;
    clock: Clock;
  }>) => { prepare(): Promise<void>; prepareShutdown(): Promise<void> };
}

type ProfileWorkerPool = Pick<WorkerPool, "snapshot" | "stopAll">;

export interface ProfileCommandActivity {
  hasUnquiescedWork(profileId: string): boolean;
  requestCancellation(profileId: string): void;
  awaitCancellation(): Promise<void>;
}

type ActivityInput = Readonly<{
  commandActivities?: ReadonlySet<ProfileCommandActivity>;
  admission: RuntimeAdmission; database: AuthorityDatabase; clock: Clock;
  supervisor: ProfileWorkerPool | { readonly state: "not-constructed" };
  lifecycle: Pick<RunRecordService, "read" | "transition" | "pause">;
}>;

function custodyObserver(input: ActivityInput, profileId: string, shuttingDown: () => boolean) {
  return ({ commands = true, workers = "all", saves = "unproved" }: Readonly<{
    commands?: boolean; workers?: "all" | "claimed"; saves?: CountedSaves;
  }> = {}) => {
    input.admission.assertLive();
    const before = input.database.custody.readProfileResourceCustody();
    const holds = profileResourceCustodyHolds(shuttingDown() ? { ...before, runs: before.runs.filter(run => run.pause?.state !== "paused" && run.lifecycle.state !== "parked-write"),
      writeIntents: before.writeIntents.filter(intent => intent.status === "attempting" && !("runId" in intent && before.runs.some(run => run.envelope.runId === intent.runId && run.lifecycle.state === "parked-write"))) } : before, saves);
    if (!("state" in input.supervisor)) holds.children = input.supervisor.snapshot().filter(member => member.state !== "exited"
      && (workers === "all" || member.activity?.runId !== undefined)).length;
    const after = input.database.custody.readProfileResourceCustody();
    if (before !== after && canonicalJsonStringify(before) !== canonicalJsonStringify(after)) throw new Error("profile-resource-custody-changed");
    if (commands) for (const activity of input.commandActivities ?? []) if (activity.hasUnquiescedWork(profileId)) holds.commands++;
    return holds;
  };
}

export function composeProfileActivity(input: ActivityInput) {
  const profileId = input.admission.profileBinding.profileId;
  let shutdown = false;
  let drain: { state: "pending"; completion: Promise<void> } | { state: "complete" } | { state: "failed"; error: unknown } | undefined;
  const observe = custodyObserver(input, profileId, () => shutdown);
  const requestDrain = (requestedProfileId: string, forShutdown: boolean) => {
    if (requestedProfileId !== profileId) throw new Error("profile-resource-owner-mismatch");
    if (drain !== undefined) return;
    if (forShutdown) shutdown = true;
    const completion = drainProfileWork(input, profileId, forShutdown, () => activeCustodyCounts(observe({ commands: false })) !== undefined);
    drain = { state: "pending", completion };
    void completion.then(() => { drain = { state: "complete" }; }, error => { drain = { state: "failed", error }; });
  };
  return Object.freeze({
    busyReason(requestedProfileId: string): string {
      if (requestedProfileId !== profileId) throw new Error("profile-resource-owner-mismatch");
      return drain?.state === "pending" ? "busy-drain-pending" : custodyHoldsReason(observe());
    },
    busyCounts(requestedProfileId: string): ProfileBusyCounts | undefined {
      if (requestedProfileId !== profileId) throw new Error("profile-resource-owner-mismatch");
      return activeCustodyCounts(observe());
    },
    deletionBusyCounts(requestedProfileId: string): ProfileBusyCounts | undefined {
      if (requestedProfileId !== profileId) throw new Error("profile-resource-owner-mismatch");
      return activeCustodyCounts(observe({ saves: "all" }));
    },
    assertDuoSwitchIdle(requestedProfileId: string): void {
      if (requestedProfileId !== profileId) throw new Error("profile-resource-owner-mismatch");
      if (drain?.state === "failed") throw drain.error;
      const busyCounts = activeCustodyCounts(observe({ workers: "claimed", saves: "all" }));
      if (drain?.state === "pending" || busyCounts !== undefined) throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_BUSY", { busyCounts });
    },
    hasUnquiescedWork(requestedProfileId: string): boolean {
      if (requestedProfileId !== profileId) throw new Error("profile-resource-owner-mismatch");
      if (drain?.state === "failed") throw drain.error;
      return drain?.state === "pending" || activeCustodyCounts(observe()) !== undefined;
    },
    requestShutdown(requestedProfileId: string): void { requestDrain(requestedProfileId, true); },
    requestCancellation(requestedProfileId: string): void { requestDrain(requestedProfileId, false); },
    awaitCancellation(): Promise<void> {
      if (drain === undefined) throw new Error("profile-cancellation-unrequested");
      if (drain.state === "failed") throw drain.error;
      return drain.state === "pending" ? drain.completion : Promise.resolve();
    },
  });
}

type Context = ReturnType<typeof composeSelectedProfileStorage>;

export interface ProfileRuntimeStorage {
  readonly settlement: ReturnType<typeof createProfileSessionPorts>["settlement"];
  readonly session: ReturnType<typeof createProfileSessionPorts>["session"];
  assertMachineOwner(admission: RuntimeAdmission): void;
  assertCurrent(token: string): void;
  selectedContext(token: string): Context;
  prepareSelectedContext(token: string): Promise<Context>;
}

export interface ProfileRuntimeActivity {
  registerCommandActivity(token: string, activity: ProfileCommandActivity): void;
  beginSupervisorConstruction(token: string): void;
  bindSupervisor(token: string, supervisor: ProfileWorkerPool): void;
  workerExited(owner: RuntimeAdmission, member: WorkerPoolMember): void;
}

export interface ProfileRuntimeLogout {
  beginClose(purpose?: "logout" | "shutdown"): void;
  busyCounts(profileId: string): ProfileBusyCounts | undefined;
  logoutHeld(profileId: string): boolean;
  drainForLogout(token: string, boundary?: { close: () => Promise<void>; commit: AccountDeletionCommit }): Promise<void>;
  awaitClosurePreparation(profileId: string): Promise<void>;
  close(purpose?: "logout" | "shutdown"): Promise<void>;
}

type Preparation = { state: "pending"; completion: Promise<void> } | { state: "ready" } | { state: "failed"; error: unknown };
type LogoutDrain = { epoch: number } & ({ state: "pending"; completion: Promise<void> }
  | { state: "ready"; commandId: string; deletion: boolean; custody: ReturnType<AuthorityDatabase["custody"]["readProfileResourceCustody"]> }
  | { state: "busy"; commandId: string; deletion: boolean; disconnected: boolean }
  | { state: "failed"; error: unknown });
type Supervision = { state: "not-constructed" } | { state: "constructing" } | { state: "bound"; owner: ProfileWorkerPool };
type LogoutClosure = { epoch: number; source: ReturnType<AuthorityDatabase["logout"]["capturePendingLogoutSource"]>;
  custody: ReturnType<AuthorityDatabase["custody"]["readProfileResourceCustody"]>;
  operationId?: string; busy?: ProfileBusyCounts | false; stopped?: Awaited<ReturnType<AuthorityDatabase["logout"]["settlePendingLogout"]>> };
export type Owned = { commandActivities?: Set<ProfileCommandActivity>; logoutDrain?: LogoutDrain; logout?: LogoutClosure; supervision: Supervision; admission: RuntimeAdmission; credentials: CredentialStore; context?: Context; activity?: ReturnType<typeof composeProfileActivity>;
  inventory?: ReturnType<ProfileRuntimeDependencies["composeProfileClosureInventory"]>; preparation?: Preparation; contextOpening?: Promise<Context>; state: "open" | "closing" | "closed" };
export type Resources = ReadonlyMap<string, { ordinary?: Owned; settlement?: Pick<Owned, "admission" | "credentials"> }>;

type RuntimeInput = Readonly<{
  admission: RuntimeAdmission; hostFacts: HostConfigFacts; clock: Clock;
  credentialHooks?: CredentialStoreHooks;
  onboardingDuo?: ProfileOnboardingDuoProvider;
}>;

function profileOwners(dependencies: ProfileRuntimeDependencies, input: RuntimeInput, getSession: () => ProfileRuntimeStorage["session"]) {
  const { composeProfileClosureInventory } = dependencies, machine = requireRuntimeAdmission(input.admission);
  const resources = new Map<string, { ordinary?: Owned; settlement?: Pick<Owned, "admission" | "credentials"> }>();
  const createActivity = (entry: Owned, context: Context) => {
    if (entry.supervision.state === "constructing") throw new RuntimeCustodyUncertainError([new Error("profile-supervisor-construction-unproved")]);
    return composeProfileActivity({ commandActivities: entry.commandActivities ??= new Set(), admission: entry.admission, database: context.database,
      clock: input.clock, supervisor: entry.supervision.state === "bound" ? entry.supervision.owner : entry.supervision,
      lifecycle: new RunRecordService({ database: context.database, clock: input.clock, ids: { uuid: randomUUID }, publishQueued: () => { throw new Error("profile custody cannot enqueue runs"); } }) });
  };
  const selectedEntry = (expected?: RuntimeAdmission) => {
    const selected = captureSelectedProfileStorage(machine), entry = resources.get(selected.profileId)?.ordinary;
    if (entry === undefined || expected !== undefined && expected !== entry.admission) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
    if (entry.state !== "open" || entry.preparation !== undefined || entry.contextOpening !== undefined || getSession().duoReenrolCommitHeld(selected.profileId)) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
    return { entry, profileId: selected.profileId };
  };
  const createContext = (entry: Owned, profileId: string, opened?: OpenedSelectedAuthority): Context => {
    const created = composeSelectedProfileStorage(dependencies, { machineAdmission: machine, admission: entry.admission, credentials: entry.credentials,
      hostFacts: input.hostFacts, clock: input.clock, deferSlowOperations: true, opened, assertOrdinaryOwner: () => {
        if (entry.state !== "open" || getSession().duoReenrolCommitHeld(profileId)) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
      } });
    entry.context = created;
    (entry.commandActivities ??= new Set()).add({ hasUnquiescedWork: () => created.sessionBackups.hasUnquiescedWork(),
      requestCancellation: () => { created.sessionBackups.requestCancellation(); }, awaitCancellation: () => created.sessionBackups.awaitCancellation() });
    return created;
  };
  const contextFor = (expected?: RuntimeAdmission): Context => {
    const { entry, profileId } = selectedEntry(expected);
    return entry.context ?? createContext(entry, profileId);
  };
  const initializeOwners = (profileId: string, expected: RuntimeAdmission): Owned => {
    const context = contextFor(expected), entry = resources.get(profileId)?.ordinary;
    if (entry === undefined) throw new Error("profile-authority-unavailable");
    entry.activity ??= createActivity(entry, context);
    entry.inventory ??= composeProfileClosureInventory({ admission: entry.admission, database: context.database, hostFacts: input.hostFacts, clock: input.clock });
    return entry;
  };
  const assertCurrent = (token: string): void => withOperationProof(() => {
    const available = getSession().prepareCurrentStorage(token);
    if (available.state !== "available") throw new ProfileSessionRefusedError(available.code);
    const entry = resources.get(available.profileId)?.ordinary;
    if (entry === undefined || entry.state !== "open" || entry.preparation !== undefined) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
    entry.admission.assertProfileRuntime();
    const selected = captureSelectedProfileStorage(machine);
    if (selected.profileId !== available.profileId || selected.epoch !== available.epoch) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
  });
  const logout = createProfileRuntimeLogout({ machine, resources, clock: input.clock, initializeOwners, createActivity, getSession,
    drainForLogout: drainForLogout.bind(null, { machine, resources, initializeOwners, captureSelectedProfileStorage, getSession, assertCurrent }), checkDrainCustody });
  return { machine, resources, initializeOwners, contextFor, selectedEntry, createContext, assertCurrent, logout };
}

type Owners = ReturnType<typeof profileOwners>;

function idleFence({ resources, initializeOwners, logout }: Owners): ProfileIdleFence {
  return { withIdleProfile: (profileId, body) => {
    const entry = resources.get(profileId)?.ordinary;
    if (entry?.logoutDrain?.state === "pending" || entry?.logoutDrain?.state === "busy") throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_BUSY", { busyCounts: logout.busyCounts(profileId) });
    if (entry === undefined || entry.state !== "open" || entry.preparation !== undefined) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
    const owned = initializeOwners(profileId, entry.admission), context = owned.context, activity = owned.activity;
    if (context === undefined || activity === undefined) throw new RuntimeCustodyUncertainError([new Error("profile-resource-custody-unavailable")]);
    try {
      return context.database.withAuthorityTransaction(() => {
        activity.assertDuoSwitchIdle(profileId);
        return body();
      });
    } catch (error) {
      if (error instanceof AuthorityWriterBusyError) throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_BUSY");
      throw error;
    }
  } };
}

function runtimeSession(owners: Owners, input: RuntimeInput) {
  const { machine, resources, logout, contextFor } = owners;
  return createProfileSessionPorts({ machineRoot: machine.stateRoot, admission: machine, clock: input.clock,
    ...(input.onboardingDuo === undefined ? {} : { onboardingDuo: input.onboardingDuo }),
    idleFence: idleFence(owners),
    credentialsFor: (admission, purpose) => {
      const profileId = admission.profileBinding.profileId, entry = resources.get(profileId) ?? {};
      const current = entry[purpose];
      if (current?.admission === admission) { assertCredentialStoreOwner(current.credentials, admission); return current.credentials; }
      if (purpose === "ordinary" && entry.ordinary?.context !== undefined && entry.ordinary.state !== "closed") throw new Error("profile-resource-custody-unavailable");
      const credentials = createCredentialStore({ admission, stateRoot: admission.stateRoot, hooks: input.credentialHooks });
      assertCredentialStoreOwner(credentials, admission);
      if (purpose === "ordinary") entry.ordinary = { admission, credentials, supervision: { state: "not-constructed" }, state: "open" };
      else entry.settlement = { admission, credentials };
      resources.set(profileId, entry);
      return credentials;
    },
    prepareLogoutContinuation: logout.prepareColdLogout,
    completedLogout: logout.completedLogout,
    settings: { read: () => contextFor().settings.read() },
    account: { readAuthority: admission => contextFor(admission).accountAuthority.readAuthority(admission),
      revalidateAuthority: (capture, admission) => contextFor(admission).accountAuthority.revalidateAuthority(capture, admission) },
    sessionChange: profileId => {
      const held = startupStandingForProfile(machine.lifetime, profileId);
      if (held?.standing === "held") throw new ProfileSessionRefusedError(held.code, { cause: held.cause });
      const entry = resources.get(profileId)?.ordinary;
      return entry?.context !== undefined && entry.state !== "closed"
        ? { state: "refused", code: "PROFILE_TRANSITION_BLOCKED", message: ERROR_CATALOG.PROFILE_TRANSITION_BLOCKED.text, busyCounts: logout.busyCounts(profileId) }
        : { state: "closed" };
    },
    prepareLogout: logout.prepareLogout,
    activity: logout.activity,
    closeStorage: logout.closeStorage,
  });
}

function runtimeActivity({ machine, resources, logout, assertCurrent, contextFor }: Owners, input: RuntimeInput) {
  return Object.freeze<ProfileRuntimeActivity>({
    registerCommandActivity(token: string, activity: ProfileCommandActivity): void {
      assertCurrent(token);
      const entry = resources.get(contextFor().admission.profileBinding.profileId)?.ordinary;
      if (entry === undefined || entry.preparation !== undefined) throw new Error('profile-command-activity-unavailable');
      const activities = entry.commandActivities ??= new Set();
      if (activities.has(activity)) throw new Error('profile-command-activity-already-registered');
      activities.add(activity);
    },
    beginSupervisorConstruction(token: string): void {
      assertCurrent(token);
      const entry = resources.get(contextFor().admission.profileBinding.profileId)?.ordinary;
      if (entry === undefined || entry.supervision.state !== "not-constructed" || entry.activity !== undefined) throw new Error("profile-supervisor-owner-mismatch");
      entry.supervision = { state: "constructing" };
    },
    bindSupervisor(token: string, supervisor: ProfileWorkerPool): void {
      assertCurrent(token);
      const entry = resources.get(contextFor().admission.profileBinding.profileId)?.ordinary;
      if (entry === undefined || entry.supervision.state !== "constructing" || entry.activity !== undefined) throw new Error("profile-supervisor-owner-mismatch");
      entry.supervision = { state: "bound", owner: supervisor };
    },
    workerExited(owner: RuntimeAdmission, member: WorkerPoolMember): void {
      const profileId = owner.profileBinding.profileId, entry = resources.get(profileId)?.ordinary;
      if (entry === undefined || entry.admission !== owner || entry.context === undefined || entry.supervision.state !== "bound") throw new Error("profile-exit-owner-mismatch");
      try { owner.assertProfileRuntime(); }
      catch (error) {
        if (hasUnprovedSourceClosure(error)) { owner.retainSourceClosure(error); machine.retainSourceClosure(error); throw error; }
        if (entry.logout === undefined) throw error;
        logout.pendingLogout(profileId, entry);
        return;
      }
      const lifetime = machine.lifetime;
      if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("profile-exit-controller-required");
      reconcileExitedWorker({ machine, admission: owner, database: entry.context.database,
        lifecycle: new RunRecordService({ database: entry.context.database, clock: input.clock, ids: { uuid: randomUUID }, publishQueued: () => { throw new Error("profile custody cannot enqueue runs"); } }),
        clock: input.clock, workerId: member.workerId, lock: lifetime });
    },
  });
}

export function composeProfileRuntime(dependencies: ProfileRuntimeDependencies, input: RuntimeInput) {
  const owners = profileOwners(dependencies, input, () => session);
  const { machine, assertCurrent, contextFor, selectedEntry, createContext, logout } = owners;
  const { session, settlement } = runtimeSession(owners, input);
  const storage = Object.freeze<ProfileRuntimeStorage>({
    session, settlement,
    assertMachineOwner(admission: RuntimeAdmission): void { if (admission !== machine) throw new Error("profile-machine-owner-mismatch"); machine.assertLive(); },
    assertCurrent,
    selectedContext(token: string): Context { assertCurrent(token); return contextFor(); },
    prepareSelectedContext(token: string): Promise<Context> {
      assertCurrent(token);
      const { entry, profileId } = selectedEntry();
      return prepareSelectedContext(entry, () => openSelectedAuthority({ admission: entry.admission, credentials: entry.credentials, clock: input.clock,
        createSlowOperationEvents: dependencies.createSlowOperationEvents }), opened => createContext(entry, profileId, opened));
    },
  });
  const activity = runtimeActivity(owners, input);
  return Object.freeze({
    storage,
    activity,
    logout: Object.freeze<ProfileRuntimeLogout>({
      beginClose: logout.beginClose,
      busyCounts: logout.busyCounts,
      logoutHeld: logout.logoutHeld,
      drainForLogout: logout.drainForLogout,
      awaitClosurePreparation: logout.awaitClosurePreparation,
      close: logout.close,
    }),
  });
}
