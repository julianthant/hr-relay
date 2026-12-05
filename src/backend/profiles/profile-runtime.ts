import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { CredentialStore } from "../../models/config/credential-store.js";
import type { HostConfigFacts } from "../../models/config/host-display.js";
import type { DebugEvent } from "../../models/events/timeline.js";
import { ERROR_CATALOG } from "../../models/failures/error-catalog.js";
import type { ProfileBusyCounts } from "../../models/profiles/public-profile.js";
import { runClaim } from "../../models/run/record.js";
import type { WorkerPoolMember } from "../../models/run/worker-slot.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../rules/identity/ids.js";
import type { Clock } from "../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { createChatGptAccountService } from "../accounts/chatgpt-account-service.js";
import { resolveConfigWithProvenance } from "../app/config/resolve.js";
import { requireLifecycleApplied, RunRecordService } from "../runs/lifecycle/run-record-service.js";
import { reconcileExitedWorker } from "../runs/lifecycle/startup-crash-recovery.js";
import { activeSettingsConfig, activeSettingsRuntimeIdentity, createCredentialSecretSource, readAdmittedProfileIdentity, readBootSettings, type createSettingsRuntimeReader } from "../runtime/settings/settings-runtime.js";
import { requireStoppedPool, type WorkerPool } from "../runtime/workers/worker-pool.js";
import { requireRuntimeAdmission } from "../storage/admission/admission-identity.js";
import type { RuntimeAdmission } from "../storage/admission/admission.js";
import { RuntimeLifetimeLock } from "../storage/admission/lifetime-lock.js";
import { withOperationProof } from "../storage/configuration/credential-safe-file.js";
import { assertCredentialStoreOwner, createCredentialStore, type CredentialStoreHooks } from "../storage/configuration/credential-store.js";
import { createSessionBackups } from "../storage/maintenance/session-backups.js";
import { RuntimeCustodyUncertainError, startupStandingForProfile } from "../storage/maintenance/startup-person-stores.js";
import { hasUnprovedSourceClosure } from "../storage/source-closure.js";
import { AuthorityDatabase } from "../storage/sqlite/authority-database.js";
import { AuthorityWriterBusyError } from "../storage/sqlite/authority-errors.js";
import type { SlowOperationHook } from "../storage/sqlite/authority-repositories.js";
import type { ProfileOnboardingDuoProvider } from "./onboarding-duo.js";
import { ProfileSessionRefusedError } from "./profile-errors.js";
import { activeCustodyCounts, createProfileRuntimeLogout, custodyHoldsReason, profileResourceCustodyHolds } from "./profile-runtime-logout.js";
import { createProfileSession } from "./profile-session.js";

type SlowOperationEvents = Readonly<{
  hook: SlowOperationHook;
  attach: (debugEvents: { emit(input: Omit<DebugEvent, "build" | "pid" | "pinned">): unknown }) => void;
}>;

interface ProfileStorageDependencies {
  readonly assertProfileBrowserRoot: (admission: RuntimeAdmission, path: string) => void;
  readonly composeProfileSettings: (input: Parameters<typeof createSettingsRuntimeReader>[0] & {
    readonly database: Pick<AuthorityDatabase, "withAuthorityReadSnapshot" | "authority">;
  }) => { read(): ReturnType<ReturnType<typeof createSettingsRuntimeReader>["read"]> };
  readonly createSlowOperationEvents: (category: "http", clock: Clock) => SlowOperationEvents;
  readonly attachStorageSlowOperations: (events: SlowOperationEvents, database: AuthorityDatabase, clock: Clock, stateRoot: string) => void;
}

interface ProfileRuntimeDependencies extends ProfileStorageDependencies {
  readonly composeProfileClosureInventory: (input: Readonly<{
    admission: RuntimeAdmission;
    database: AuthorityDatabase;
    hostFacts: HostConfigFacts;
    clock: Clock;
  }>) => { prepare(): Promise<void>; prepareShutdown(): Promise<void> };
}

/** The profile runtime's worker pool, or none before the dashboard composition builds it (then no worker process exists). */
type ProfileWorkerPool = Pick<WorkerPool, "snapshot" | "stopAll">;

export interface ProfileCommandActivity {
  hasUnquiescedWork(profileId: string): boolean;
  requestCancellation(profileId: string): void;
  awaitCancellation(): Promise<void>;
}

export function composeProfileActivity(input: Readonly<{
  commandActivities?: ReadonlySet<ProfileCommandActivity>;
  admission: RuntimeAdmission; database: AuthorityDatabase; clock: Clock;
  supervisor: ProfileWorkerPool | { readonly state: "not-constructed" };
  lifecycle: Pick<RunRecordService, "read" | "transition" | "pause">;
}>) {
  const profileId = input.admission.profileBinding.profileId;
  let shutdown = false;
  let drain: { state: "pending"; completion: Promise<void> } | { state: "complete" } | { state: "failed"; error: unknown } | undefined;
  const observe = (includeCommands = true, workerCustody: "all" | "claimed" = "all") => {
    input.admission.assertLive();
    const before = input.database.readProfileResourceCustody();
    const holds = profileResourceCustodyHolds(shutdown ? { ...before, runs: before.runs.filter(run => run.pause?.state !== "paused" && run.lifecycle.state !== "parked-write"),
      writeIntents: before.writeIntents.filter(intent => intent.status === "attempting" && !("runId" in intent && before.runs.some(run => run.envelope.runId === intent.runId && run.lifecycle.state === "parked-write"))) } : before);
    if (!("state" in input.supervisor)) holds.children = input.supervisor.snapshot().filter(member => member.state !== "exited"
      && (workerCustody === "all" || member.activity?.runId !== undefined)).length;
    const after = input.database.readProfileResourceCustody();
    if (canonicalJsonStringify(before) !== canonicalJsonStringify(after)) throw new Error("profile-resource-custody-changed");
    if (includeCommands) for (const activity of input.commandActivities ?? []) if (activity.hasUnquiescedWork(profileId)) holds.commands++;
    return holds;
  };
  const busy = (includeCommands = true) => activeCustodyCounts(observe(includeCommands)) !== undefined;
  return Object.freeze({
    /** The same holds hasUnquiescedWork tests, under the shutdown filter once shutdown is requested. */
    busyReason(requestedProfileId: string): string {
      if (requestedProfileId !== profileId) throw new Error("profile-resource-owner-mismatch");
      return drain?.state === "pending" ? "busy-drain-pending" : custodyHoldsReason(observe());
    },
    busyCounts(requestedProfileId: string): ProfileBusyCounts | undefined {
      if (requestedProfileId !== profileId) throw new Error("profile-resource-owner-mismatch");
      return activeCustodyCounts(observe());
    },
    assertDuoSwitchIdle(requestedProfileId: string): void {
      if (requestedProfileId !== profileId) throw new Error("profile-resource-owner-mismatch");
      if (drain?.state === "failed") throw drain.error;
      const busyCounts = activeCustodyCounts(observe(true, "claimed"));
      if (drain?.state === "pending" || busyCounts !== undefined) throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_BUSY", { busyCounts });
    },
    hasUnquiescedWork(requestedProfileId: string): boolean {
      if (requestedProfileId !== profileId) throw new Error("profile-resource-owner-mismatch");
      if (drain?.state === "failed") throw drain.error;
      return drain?.state === "pending" || busy();
    },
    requestShutdown(requestedProfileId: string): void {
      if (requestedProfileId !== profileId) throw new Error("profile-resource-owner-mismatch");
      if (drain !== undefined) return;
      shutdown = true;
      const failures: unknown[] = [], pending: Promise<void>[] = [];
      for (const activity of input.commandActivities ?? []) {
        try { activity.requestCancellation(profileId); } catch (error) { failures.push(error); }
        try { pending.push(activity.awaitCancellation()); } catch (error) { failures.push(error); }
      }
      pending.push((async () => {
        input.database.withAuthorityTransaction(repositories => {
          if (repositories.runs.admission().state === "open") {
            const runtime = repositories.runtimeConfig.get();
            if (runtime === undefined) throw new Error("application-runtime-unavailable");
            repositories.runs.holdAdmission({ commandId: randomUUID(), runtimeGeneration: runtime.generation, reason: "shutdown" });
          }
          for (const run of input.database.readApplicationActivity().runs) {
            if (run.lifecycle.state === "terminal" || run.lifecycle.state === "parked-write") continue;
            requireLifecycleApplied(input.lifecycle.pause({ commandId: randomUUID(), runId: run.envelope.runId, expectedVersion: run.version }));
          }
        });
        // Each child finishes or parks its run and its exit settles it; stopAll owns every wait.
        if ("state" in input.supervisor) {
          if (busy(false)) throw new Error("profile-resource-closure-unproved");
        } else requireStoppedPool(await input.supervisor.stopAll("shutdown"));
      })());
      const completion = Promise.allSettled(pending).then(results => {
        const errors: unknown[] = [...failures];
        for (const result of results) if (result.status === 'rejected') { const reason: unknown = result.reason; errors.push(reason); }
        if (errors.length) throw new AggregateError(errors, 'profile-resource-shutdown-unproved');
      });
      drain = { state: "pending", completion };
      void completion.then(() => { drain = { state: "complete" }; }, error => { drain = { state: "failed", error }; });
    },
    requestCancellation(requestedProfileId: string): void {
      if (requestedProfileId !== profileId) throw new Error("profile-resource-owner-mismatch");
      if (drain !== undefined) return;
      const failures: unknown[] = [], pending: Promise<void>[] = [];
      for (const activity of input.commandActivities ?? []) {
        try { activity.requestCancellation(profileId); } catch (error) { failures.push(error); }
        try { pending.push(activity.awaitCancellation()); } catch (error) { failures.push(error); }
      }
      try {
        for (const run of input.database.readProfileResourceCustody().runs) {
          try {
            const current = input.lifecycle.read(run.envelope.runId);
            if (current.state !== 'present') throw new Error('profile-run-custody-unavailable');
            if (current.run.lifecycle.state === 'terminal' || current.run.lifecycle.state === 'parked-write') continue;
            if (current.run.cancelRequested === true) continue;
            // Logout cancels a claimed run that stands alone; any other run pauses, so never-claimed work and run graphs resume after the next sign-in.
            const standalone = current.run.envelope.parent === undefined
              && input.database.authority.runs.listChildren(current.run.envelope.runId).every(child => child.lifecycle.state === 'terminal');
            if (runClaim(current.run) !== undefined && standalone) requireLifecycleApplied(input.lifecycle.transition({ commandId: randomUUID(), runId: current.run.envelope.runId,
              expectedVersion: current.run.version, lifecycle: { state: 'terminal', outcome: 'cancelled', endedAt: input.clock.now().toISOString(),
                errorSummary: `RUN_LOGOUT_CANCELLED: ${ERROR_CATALOG.RUN_LOGOUT_CANCELLED.text}` } }));
            else if (current.run.pause === undefined) requireLifecycleApplied(input.lifecycle.pause({ commandId: randomUUID(), runId: current.run.envelope.runId, expectedVersion: current.run.version }));
          } catch (error) { failures.push(error); }
        }
      } catch (error) { failures.push(error); }
      // Paused claims settle at their worker's next step boundary before it exits; stopAll owns every wait, as on shutdown.
      try {
        pending.push('state' in input.supervisor
          ? (busy(false) ? Promise.reject(new Error('profile-resource-closure-unproved')) : Promise.resolve())
          : input.supervisor.stopAll('logout').then(requireStoppedPool));
      } catch (error) { failures.push(error); }
      const completion = Promise.allSettled(pending).then(results => {
        const errors: unknown[] = [...failures];
        for (const result of results) if (result.status === 'rejected') { const reason: unknown = result.reason; errors.push(reason); }
        if (errors.length) throw new AggregateError(errors, 'profile-resource-drain-unproved');
      });
      drain = { state: "pending", completion };
      void completion.then(() => { drain = { state: "complete" }; }, error => { drain = { state: "failed", error }; });
    },
    awaitCancellation(): Promise<void> {
      if (drain === undefined) throw new Error("profile-cancellation-unrequested");
      if (drain.state === "failed") throw drain.error;
      return drain.state === "pending" ? drain.completion : Promise.resolve();
    },
  });
}

export function captureSelectedProfileStorage(machineAdmission: RuntimeAdmission) {
  const machine = requireRuntimeAdmission(machineAdmission);
  const selection = machine.readProfileRegistry();
  const profileId = selection.activeProfileId, epoch = selection.sessionGeneration;
  if (profileId === null) throw new Error("profile-session-stale");
  const authorityPath = join(machine.stateRoot, "profiles", profileId, "state.db");
  const assertCurrent = (): void => {
    machine.checks.assertStateRoot(authorityPath);
    const current = machine.readProfileRegistry();
    if (current.activeProfileId !== profileId || current.sessionGeneration !== epoch
      || !current.profiles.some(row => row.profileId === profileId && row.lifecycle === "ready" && row.credentialState === "saved")) {
      throw new Error("profile-session-stale");
    }
  };
  assertCurrent();
  return Object.freeze({ profileId, epoch, authorityPath, assertCurrent });
}

export function composeSelectedProfileStorage({ assertProfileBrowserRoot, composeProfileSettings,
  createSlowOperationEvents, attachStorageSlowOperations }: ProfileStorageDependencies, input: Readonly<{
  machineAdmission: RuntimeAdmission;
  admission: RuntimeAdmission;
  credentials: CredentialStore;
  hostFacts: HostConfigFacts;
  clock: Clock;
  assertOrdinaryOwner?: () => void;
  deferSlowOperations?: boolean;
}>) {
  const admission = requireRuntimeAdmission(input.admission);
  const machine = requireRuntimeAdmission(input.machineAdmission);
  admission.assertProfileRuntime();
  const binding = admission.profileBinding;
  const selected = captureSelectedProfileStorage(machine);
  if (selected.profileId !== binding.profileId || selected.authorityPath !== join(admission.stateRoot, "state.db")) throw new Error("profile-account-owner-mismatch");
  const assertCurrent = (): void => {
    input.assertOrdinaryOwner?.();
    admission.assertProfileRuntime();
    selected.assertCurrent();
  };
  assertCurrent();
  const stateRoot = admission.stateRoot;
  const resolveSettings = (settings: unknown) => {
    assertCurrent();
    const resolved = resolveConfigWithProvenance(settings, input.hostFacts, input.clock, { stateRoot, artifactRoot: admission.artifactRoot });
    assertProfileBrowserRoot(admission, resolved.config.paths.browserProfileRoot);
    return resolved;
  };
  const slowOperations = createSlowOperationEvents("http", input.clock);
  const database = AuthorityDatabase.open(admission, {
    path: join(stateRoot, "state.db"), busyTimeoutMs: 5000, migrationOwner: "selected-profile-runtime",
  }, input.clock, undefined, undefined, undefined, input.credentials, slowOperations.hook);
  if (input.deferSlowOperations !== true) attachStorageSlowOperations(slowOperations, database, input.clock, stateRoot);
  const sessionBackups = createSessionBackups({ admission, database, clock: input.clock, directory: join(stateRoot, "backups", "authority") });
  try {
    database.withAuthorityTransaction(repositories => {
      assertCurrent();
      const saved = readBootSettings(repositories);
      if (repositories.runtimeConfig.get() !== undefined) return;
      const resolved = resolveSettings(saved.settings);
      const now = input.clock.now().toISOString(), configSnapshotId = randomUUID();
      const snapshot = { configSnapshotId, revision: saved.revision, fingerprint: resolved.fingerprint, capturedAt: now,
        capturedBy: LOCAL_OPERATOR_ACTOR_ID, config: resolved.config, preferences: resolved.preferences, preferencesFingerprint: resolved.preferencesFingerprint, provenance: resolved.provenance };
      repositories.runtimeConfig.initialize(snapshot);
    });
    assertProfileBrowserRoot(admission, database.withAuthorityReadSnapshot(() => activeSettingsConfig(database.authority)).paths.browserProfileRoot);
    const account = createChatGptAccountService({ admission, stateRoot, clock: input.clock });
    const reader = composeProfileSettings({ database, hostFacts: input.hostFacts, clock: input.clock,
      runtimeStoragePair: { stateRoot, artifactRoot: admission.artifactRoot }, active: activeSettingsRuntimeIdentity });
    const settings = Object.freeze({ read: () => {
      assertCurrent();
      const value = reader.read();
      assertCurrent();
      return value;
    } });
    const protectedSecrets = createCredentialSecretSource({ read: () => { assertCurrent(); return input.credentials.read(); } }, () => { const identity = readAdmittedProfileIdentity(machine, admission); assertCurrent(); return identity; });
    const accountAuthority = Object.freeze({
      readAuthority: async (expectedAdmission: RuntimeAdmission = admission) => {
        if (expectedAdmission !== admission) throw new Error("profile-account-owner-mismatch");
        assertCurrent();
        const captured = await account.readAuthority(admission);
        assertCurrent();
        return captured;
      },
      revalidateAuthority: (captured: Parameters<typeof account.revalidateAuthority>[0], expectedAdmission: RuntimeAdmission = admission) => {
        if (expectedAdmission !== admission) throw new Error("profile-account-owner-mismatch");
        assertCurrent();
        return account.revalidateAuthority(captured, admission);
      },
    });
    return Object.freeze({ admission, profileEpoch: selected.epoch, credentials: input.credentials, database, account, accountAuthority, settings, protectedSecrets, assertCurrent, resolveSettings, sessionBackups,
      attachSlowOperations: slowOperations.attach });
  } catch (error) {
    sessionBackups.requestCancellation();
    try { database.close(); }
    catch (closeError) { throw new RuntimeCustodyUncertainError([error, closeError]); }
    throw error;
  }
}

type Context = ReturnType<typeof composeSelectedProfileStorage>;

export interface ProfileRuntimeStorage {
  readonly session: ReturnType<typeof createProfileSession>;
  assertMachineOwner(admission: RuntimeAdmission): void;
  assertCurrent(token: string): void;
  selectedContext(token: string): Context;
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
  drainForLogout(token: string): Promise<void>;
  awaitClosurePreparation(profileId: string): Promise<void>;
  close(purpose?: "logout" | "shutdown"): Promise<void>;
}

type Preparation = { state: "pending"; completion: Promise<void> } | { state: "ready" } | { state: "failed"; error: unknown };
type LogoutDrain = { epoch: number } & ({ state: "pending"; completion: Promise<void> }
  | { state: "ready"; commandId: string; custody: ReturnType<AuthorityDatabase["readProfileResourceCustody"]> }
  | { state: "busy"; commandId: string }
  | { state: "failed"; error: unknown });
type Supervision = { state: "not-constructed" } | { state: "constructing" } | { state: "bound"; owner: ProfileWorkerPool };
type LogoutClosure = { epoch: number; source: ReturnType<AuthorityDatabase["capturePendingLogoutSource"]>;
  custody: ReturnType<AuthorityDatabase["readProfileResourceCustody"]>;
  operationId?: string; busy?: ProfileBusyCounts | false; stopped?: Awaited<ReturnType<AuthorityDatabase["settlePendingLogout"]>> };
export type Owned = { commandActivities?: Set<ProfileCommandActivity>; logoutDrain?: LogoutDrain; logout?: LogoutClosure; supervision: Supervision; admission: RuntimeAdmission; credentials: CredentialStore; context?: Context; activity?: ReturnType<typeof composeProfileActivity>;
  inventory?: ReturnType<ProfileRuntimeDependencies["composeProfileClosureInventory"]>; preparation?: Preparation; state: "open" | "closing" | "closed" };

export function composeProfileRuntime(dependencies: ProfileRuntimeDependencies, input: Readonly<{
  admission: RuntimeAdmission; hostFacts: HostConfigFacts; clock: Clock;
  credentialHooks?: CredentialStoreHooks;
  onboardingDuo?: ProfileOnboardingDuoProvider;
}>) {
  const { composeProfileClosureInventory } = dependencies, machine = requireRuntimeAdmission(input.admission);
  const resources = new Map<string, { ordinary?: Owned; settlement?: Pick<Owned, "admission" | "credentials"> }>();
  const createActivity = (entry: Owned, context: Context) => {
    if (entry.supervision.state === "constructing") throw new RuntimeCustodyUncertainError([new Error("profile-supervisor-construction-unproved")]);
    return composeProfileActivity({ commandActivities: entry.commandActivities ??= new Set(), admission: entry.admission, database: context.database,
      clock: input.clock, supervisor: entry.supervision.state === "bound" ? entry.supervision.owner : entry.supervision,
      lifecycle: new RunRecordService({ database: context.database, clock: input.clock, ids: { uuid: randomUUID }, publishQueued: () => { throw new Error("profile custody cannot enqueue runs"); } }) });
  };
  const contextFor = (expected?: RuntimeAdmission): Context => {
    const selected = captureSelectedProfileStorage(machine), entry = resources.get(selected.profileId)?.ordinary;
    if (entry === undefined || expected !== undefined && expected !== entry.admission) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
    if (entry.state !== "open" || entry.preparation !== undefined || session.duoReenrolCommitHeld(selected.profileId)) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
    if (entry.context === undefined) {
      const created = composeSelectedProfileStorage(dependencies, { machineAdmission: machine, admission: entry.admission, credentials: entry.credentials,
        hostFacts: input.hostFacts, clock: input.clock, deferSlowOperations: true, assertOrdinaryOwner: () => {
          if (entry.state !== "open" || session.duoReenrolCommitHeld(selected.profileId)) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
        } });
      entry.context = created;
      (entry.commandActivities ??= new Set()).add({ hasUnquiescedWork: () => created.sessionBackups.hasUnquiescedWork(),
        requestCancellation: () => { created.sessionBackups.requestCancellation(); }, awaitCancellation: () => created.sessionBackups.awaitCancellation() });
    }
    return entry.context;
  };
  const initializeOwners = (profileId: string, expected: RuntimeAdmission): Owned => {
    const context = contextFor(expected), entry = resources.get(profileId)?.ordinary;
    if (entry === undefined) throw new Error("profile-authority-unavailable");
    entry.activity ??= createActivity(entry, context);
    entry.inventory ??= composeProfileClosureInventory({ admission: entry.admission, database: context.database, hostFacts: input.hostFacts, clock: input.clock });
    return entry;
  };
  const assertCurrent = (token: string): void => withOperationProof(() => {
    const available = session.prepareCurrentStorage(token);
    if (available.state !== "available") throw new ProfileSessionRefusedError(available.code);
    const entry = resources.get(available.profileId)?.ordinary;
    if (entry === undefined || entry.state !== "open" || entry.preparation !== undefined) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
    entry.admission.assertProfileRuntime();
    const selected = captureSelectedProfileStorage(machine);
    if (selected.profileId !== available.profileId || selected.epoch !== available.epoch) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
  });
  const logout = createProfileRuntimeLogout({ machine, resources, clock: input.clock, initializeOwners, createActivity, captureSelectedProfileStorage,
    getSession: () => session, assertCurrent });
  const session = createProfileSession({ machineRoot: machine.stateRoot, admission: machine, clock: input.clock,
    ...(input.onboardingDuo === undefined ? {} : { onboardingDuo: input.onboardingDuo }),
    idleFence: { withIdleProfile: (profileId, body) => {
      const entry = resources.get(profileId)?.ordinary;
      // A log out still draining this profile is a wait, not a lost session.
      if (entry?.logoutDrain?.state === "pending" || entry?.logoutDrain?.state === "busy") throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_BUSY", { busyCounts: logout.busyCounts(profileId) });
      if (entry === undefined || entry.state !== "open" || entry.preparation !== undefined) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
      const owned = initializeOwners(profileId, entry.admission), context = owned.context, activity = owned.activity;
      if (context === undefined || activity === undefined) throw new RuntimeCustodyUncertainError([new Error("profile-resource-custody-unavailable")]);
      // The proof and body's hold share one write transaction, so no claim, enqueue or lease commits between them. The swap runs
      // after this commits, synchronously and under the hold, which every session, context and guarded transaction refuses.
      try {
        return context.database.withAuthorityTransaction(() => {
          activity.assertDuoSwitchIdle(profileId);
          return body();
        });
      } catch (error) {
        // A held writer lock refuses before the proof runs, so nothing changed and the switch can retry.
        if (error instanceof AuthorityWriterBusyError) throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_BUSY");
        throw error;
      }
    } },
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
  const storage = Object.freeze<ProfileRuntimeStorage>({
    session,
    assertMachineOwner(admission: RuntimeAdmission): void { if (admission !== machine) throw new Error("profile-machine-owner-mismatch"); machine.assertLive(); },
    assertCurrent,
    selectedContext(token: string): Context { assertCurrent(token); return contextFor(); },
  });
  const activity = Object.freeze<ProfileRuntimeActivity>({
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
    /** §6 settlement for one observed exit; during a logout the logout's own settlement covers the runs and leases. */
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
