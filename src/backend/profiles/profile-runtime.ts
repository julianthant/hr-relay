import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { CredentialStore } from "../../models/config/credential-store.js";
import type { HostConfigFacts } from "../../models/config/host-display.js";
import type { DebugEvent } from "../../models/events/timeline.js";
import { ERROR_CATALOG } from "../../models/failures/error-catalog.js";
import { LogoutOperationSchema, type LogoutOperation } from "../../models/profiles/profile.js";
import type { ProfileBusyCounts } from "../../models/profiles/public-profile.js";
import { runClaim } from "../../models/run/record.js";
import type { WorkerPoolMember } from "../../models/run/worker-slot.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../rules/identity/ids.js";
import type { Clock } from "../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { createChatGptAccountService } from "../accounts/chatgpt-account-service.js";
import { resolveConfigWithProvenance } from "../app/config/resolve.js";
import { appendEmergencyFault } from "../logs/emergency-faults.js";
import { requireLifecycleApplied, RunRecordService } from "../runs/lifecycle/run-record-service.js";
import { reconcileExitedWorker, reconcileStoppedLogout } from "../runs/lifecycle/startup-crash-recovery.js";
import { profileBrowserClosure } from "../runtime/browser/profile-browser-closure.js";
import { activeSettingsConfig, activeSettingsRuntimeIdentity, createCredentialSecretSource, readAdmittedProfileIdentity, readBootSettings, type createSettingsRuntimeReader } from "../runtime/settings/settings-runtime.js";
import { requireStoppedPool, type WorkerPool } from "../runtime/workers/worker-pool.js";
import { requireRuntimeAdmission } from "../storage/admission/admission-identity.js";
import type { RuntimeAdmission } from "../storage/admission/admission.js";
import { RuntimeLifetimeLock } from "../storage/admission/lifetime-lock.js";
import { readPrivateFile, withOperationProof } from "../storage/configuration/credential-safe-file.js";
import { assertCredentialStoreOwner, createCredentialStore, type CredentialStoreHooks } from "../storage/configuration/credential-store.js";
import { appendLocalDebug } from "../storage/events/local-debug-log.js";
import { createSessionBackups } from "../storage/maintenance/session-backups.js";
import { buildVersion, RuntimeCustodyUncertainError, startupStandingForProfile } from "../storage/maintenance/startup-person-stores.js";
import { hasUnprovedSourceClosure } from "../storage/source-closure.js";
import { AuthorityDatabase } from "../storage/sqlite/authority-database.js";
import { AuthorityWriterBusyError } from "../storage/sqlite/authority-errors.js";
import type { SlowOperationHook } from "../storage/sqlite/authority-repositories.js";
import type { ProfileOnboardingDuoProvider } from "./onboarding-duo.js";
import { ProfileSessionRefusedError } from "./profile-errors.js";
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

function logDrainRefusal(stateRoot: string, reason: () => string, clock: Clock): void {
  try {
    const token = reason();
    appendEmergencyFault({ stateRoot, build: buildVersion(), code: "RUNTIME_CUSTODY_UNCERTAIN", error: new Error(token), now: clock.now(), area: "profile-work-drain", reason: token });
  } catch { /* the drain refusal still reaches the caller */ }
}

/** Counts, never values, of each custody kind that holds a person's closure open; any count above zero is busy. */
function profileResourceCustodyHolds(before: ReturnType<AuthorityDatabase["readProfileResourceCustody"]>): ProfileBusyCounts {
  return { runs: before.runs.filter(run => run.lifecycle.state !== "terminal" && run.pause?.state !== "paused").length,
    writes: before.writeIntents.filter(intent => intent.status !== "committed" && intent.status !== "observed-present").length,
    duo: before.duoLeases.filter(lease => lease.state === "held").length, artifacts: before.pendingArtifacts.length, children: 0, commands: 0 };
}

function activeCustodyCounts(holds: ProfileBusyCounts): ProfileBusyCounts | undefined {
  return Object.values(holds).some(count => count > 0) ? holds : undefined;
}

/** A boot-log reason token naming only the kinds that hold the closure open, e.g. busy-runs-1-artifacts-2. */
export function custodyHoldsReason(holds: ProfileBusyCounts): string {
  const named = Object.entries(holds).filter(([, count]) => count > 0).map(([kind, count]) => `${kind}-${String(count)}`);
  return (named.length === 0 ? "busy-none" : `busy-${named.join("-")}`).slice(0, 128).replace(/-+$/u, "");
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
    machine.assertStateRoot(authorityPath);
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

const pendingLogoutServices = Object.freeze({ browserClosure: profileBrowserClosure, recover: reconcileStoppedLogout });

export function composeProfileRuntime(dependencies: ProfileRuntimeDependencies, input: Readonly<{
  admission: RuntimeAdmission; hostFacts: HostConfigFacts; clock: Clock;
  credentialHooks?: CredentialStoreHooks;
  onboardingDuo?: ProfileOnboardingDuoProvider;
}>) {
  const { composeProfileClosureInventory } = dependencies, machine = requireRuntimeAdmission(input.admission);
  type Context = ReturnType<typeof composeSelectedProfileStorage>;
  type Preparation = { state: "pending"; completion: Promise<void> } | { state: "ready" } | { state: "failed"; error: unknown };
  type LogoutDrain = { epoch: number } & ({ state: "pending"; completion: Promise<void> }
    | { state: "ready"; commandId: string; custody: ReturnType<AuthorityDatabase["readProfileResourceCustody"]> }
    | { state: "busy"; commandId: string }
    | { state: "failed"; error: unknown });
  type Supervisor = ProfileWorkerPool;
  type Supervision = { state: "not-constructed" } | { state: "constructing" } | { state: "bound"; owner: Supervisor };
  type LogoutClosure = { epoch: number; source: ReturnType<AuthorityDatabase["capturePendingLogoutSource"]>;
    custody: ReturnType<AuthorityDatabase["readProfileResourceCustody"]>;
    operationId?: string; busy?: ProfileBusyCounts | false; stopped?: Awaited<ReturnType<AuthorityDatabase["settlePendingLogout"]>> };
  type Owned = { commandActivities?: Set<ProfileCommandActivity>; logoutDrain?: LogoutDrain; logout?: LogoutClosure; supervision: Supervision; admission: RuntimeAdmission; credentials: CredentialStore; context?: Context; activity?: ReturnType<typeof composeProfileActivity>;
    inventory?: ReturnType<typeof composeProfileClosureInventory>; preparation?: Preparation; state: "open" | "closing" | "closed" };
  const completedLogouts = new Map<string, Readonly<{ profileId: string; epoch: number }>>();
  type ColdLogout = { operationId: string; completion: Promise<void>; state: "pending" | "ready" | "failed"; busy?: ProfileBusyCounts | false; error?: unknown };
  const coldLogouts = new Map<string, ColdLogout>();
  const resources = new Map<string, { ordinary?: Owned; settlement?: Pick<Owned, "admission" | "credentials"> }>();
  const createActivity = (entry: Owned, context: Context) => {
    if (entry.supervision.state === "constructing") throw new RuntimeCustodyUncertainError([new Error("profile-supervisor-construction-unproved")]);
    return composeProfileActivity({ commandActivities: entry.commandActivities ??= new Set(), admission: entry.admission, database: context.database,
      clock: input.clock, supervisor: entry.supervision.state === "bound" ? entry.supervision.owner : entry.supervision,
      lifecycle: new RunRecordService({ database: context.database, clock: input.clock, ids: { uuid: randomUUID }, publishQueued: () => { throw new Error("profile custody cannot enqueue runs"); } }) });
  };
  const busyCounts = (profileId: string): ProfileBusyCounts | undefined => {
    const entry = resources.get(profileId)?.ordinary;
    if (entry?.logout !== undefined) return entry.logout.busy || undefined;
    const cold = coldLogouts.get(profileId);
    if (cold !== undefined) return cold.busy || undefined;
    if (entry?.context !== undefined && entry.state !== "closed" && entry.supervision.state !== "constructing") {
      return (entry.activity ?? createActivity(entry, entry.context)).busyCounts(profileId);
    }
    return undefined;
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
  const pendingLogout = (profileId: string, entry: Owned): LogoutOperation => {
    try {
    if (entry.logout === undefined) throw new Error("profile-logout-source-unprepared");
    const directory = join(machine.stateRoot, "machine", "operations");
    const operations = readdirSync(directory).filter(name => name.endsWith(".json")).flatMap(name => {
      const file = readPrivateFile(join(directory, name), { label: "lock", maxBytes: 1_048_576 });
      if (file === undefined) throw new Error("profile-logout-operation-missing");
      const parsed = LogoutOperationSchema.safeParse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
      return parsed.success && parsed.data.profileId === profileId && parsed.data.phase !== "complete" ? [parsed.data] : [];
    });
    const operation = operations[0];
    if (operations.length !== 1 || operation === undefined || operation.sessionGeneration !== entry.logout.epoch
      || canonicalJsonStringify(operation.source) !== canonicalJsonStringify(entry.logout.source)
      || entry.logout.operationId !== undefined && entry.logout.operationId !== operation.operationId) throw new Error("profile-logout-operation-source-changed");
    entry.logout.operationId = operation.operationId;
    return operation;
    } catch (error) {
      if (hasUnprovedSourceClosure(error)) { machine.retainSourceClosure(error); entry.admission.retainSourceClosure(error); }
      throw error;
    }
  };
  let closePurpose: "logout" | "shutdown" = "logout";
  const prepareClosure = (profileId: string): void => {
    const entry = resources.get(profileId)?.ordinary;
    if (entry?.activity === undefined || entry.context === undefined || entry.inventory === undefined) throw new Error("profile-resource-custody-unavailable");
    if (entry.preparation !== undefined) return;
    if (entry.logout === undefined) {
      if (closePurpose === "shutdown") entry.activity.requestShutdown(profileId);
      else entry.activity.requestCancellation(profileId);
    }
    const completion = (async () => {
      await entry.activity!.awaitCancellation();
      if (entry.logout !== undefined) {
        const lifetime = machine.lifetime;
        if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("profile-logout-controller-required");
        await lifetime.awaitOwnedChildrenClosed();
        if (entry.logoutDrain?.state !== "ready") throw new Error("profile-logout-drain-unproved");
        const operation = pendingLogout(profileId, entry);
        const stopped = await entry.context!.database.settlePendingLogout(machine, operation, pendingLogoutServices);
        entry.logout.stopped = stopped;
        entry.logout.busy = activeCustodyCounts(profileResourceCustodyHolds(stopped.facts)) ?? false;
        if (!entry.logout.busy) {
          await stopped.complete();
          completedLogouts.set(operation.operationId, { profileId, epoch: operation.sessionGeneration + 1 });
        }
        stopped.dispose(); delete entry.logout.stopped;
        entry.state = "closed";
      } else {
        if (entry.activity!.hasUnquiescedWork(profileId)) { delete entry.preparation; return; }
        await entry.context!.account.close();
        if (closePurpose === "shutdown") await entry.inventory!.prepareShutdown();
        else await entry.inventory!.prepare();
      }
      entry.preparation = { state: "ready" };
    })();
    entry.preparation = { state: "pending", completion };
    void completion.catch(error => {
      if (hasUnprovedSourceClosure(error)) { machine.retainSourceClosure(error); entry.admission.retainSourceClosure(error); }
      entry.preparation = { state: "failed", error };
    });
  };
  const prepareColdLogout = (inputOperation: LogoutOperation): void => {
    if (resources.get(inputOperation.profileId)?.ordinary?.logout !== undefined) return;
    if (resources.has(inputOperation.profileId)) throw new Error("profile-logout-cold-owner-already-constructed");
    const existing = coldLogouts.get(inputOperation.profileId);
    if (existing !== undefined) {
      if (existing.operationId !== inputOperation.operationId) throw new Error("profile-logout-cold-operation-changed");
      if (existing.state === "failed") {
        if (!hasUnprovedSourceClosure(existing.error)) coldLogouts.delete(inputOperation.profileId);
        throw existing.error;
      }
      return;
    }
    machine.assertColdPendingLogout(inputOperation);
    const job: ColdLogout = {
      operationId: inputOperation.operationId, state: "pending", completion: Promise.resolve(),
    };
    coldLogouts.set(inputOperation.profileId, job);
    job.completion = (async () => {
      await Promise.resolve();
      const file = readPrivateFile(join(machine.stateRoot, "machine", "operations", `${inputOperation.operationId}.json`), { label: "lock", maxBytes: 1_048_576 });
      if (file === undefined) throw new Error("profile-logout-cold-operation-missing");
      const operation = LogoutOperationSchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
      machine.assertColdPendingLogout(operation);
      const stopped = await AuthorityDatabase.resumePendingLogout(machine, operation, pendingLogoutServices, input.clock);
      job.busy = activeCustodyCounts(profileResourceCustodyHolds(stopped.facts)) ?? false;
      if (!job.busy) {
        await stopped.complete();
      }
      stopped.dispose();
      if (!job.busy) completedLogouts.set(operation.operationId, { profileId: operation.profileId, epoch: operation.sessionGeneration + 1 });
      job.state = "ready";
    })();
    void job.completion.catch(error => {
      if (hasUnprovedSourceClosure(error)) machine.retainSourceClosure(error);
      job.state = "failed"; job.error = error;
    });
  };
  const session = createProfileSession({ machineRoot: machine.stateRoot, admission: machine, clock: input.clock,
    ...(input.onboardingDuo === undefined ? {} : { onboardingDuo: input.onboardingDuo }),
    idleFence: { withIdleProfile: (profileId, body) => {
      const entry = resources.get(profileId)?.ordinary;
      // A log out still draining this profile is a wait, not a lost session.
      if (entry?.logoutDrain?.state === "pending" || entry?.logoutDrain?.state === "busy") throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_BUSY", { busyCounts: busyCounts(profileId) });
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
    prepareLogoutContinuation: prepareColdLogout,
    completedLogout: operationId => completedLogouts.get(operationId),
    settings: { read: () => contextFor().settings.read() },
    account: { readAuthority: admission => contextFor(admission).accountAuthority.readAuthority(admission),
      revalidateAuthority: (capture, admission) => contextFor(admission).accountAuthority.revalidateAuthority(capture, admission) },
    sessionChange: profileId => {
      const held = startupStandingForProfile(machine.lifetime, profileId);
      if (held?.standing === "held") throw new ProfileSessionRefusedError(held.code, { cause: held.cause });
      const entry = resources.get(profileId)?.ordinary;
      return entry?.context !== undefined && entry.state !== "closed"
        ? { state: "refused", code: "PROFILE_TRANSITION_BLOCKED", message: ERROR_CATALOG.PROFILE_TRANSITION_BLOCKED.text, busyCounts: busyCounts(profileId) }
        : { state: "closed" };
    },
    prepareLogout: (profileId, admission) => {
      const entry = resources.get(profileId)?.ordinary, drain = entry?.logoutDrain;
      if (entry === undefined || entry.admission !== admission || entry.context === undefined || drain?.state !== "ready"
        || machine.readProfileRegistry().sessionGeneration !== drain.epoch) {
        throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED", { busyCounts: busyCounts(profileId) });
      }
      if (canonicalJsonStringify(entry.context.database.readProfileResourceCustody()) !== canonicalJsonStringify(drain.custody)) {
        // Custody changed after the idle proof: the admission hold stays and the next log out proves idle again.
        entry.logoutDrain = { state: "busy", epoch: drain.epoch, commandId: drain.commandId }; entry.state = "open";
        throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED", { busyCounts: busyCounts(profileId) });
      }
      admission.assertProfileRuntime();
      const heldAdmission = entry.context.database.authority.runs.admission();
      if (heldAdmission.state !== "draining" || heldAdmission.commandId !== drain.commandId) throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED");
      const source = entry.context.database.capturePendingLogoutSource();
      entry.logout = { epoch: drain.epoch, source, custody: drain.custody };
      return { source, intentFailed(error: unknown): never {
        const failure = new RuntimeCustodyUncertainError([error]);
        entry.preparation = { state: "failed", error: failure };
        throw failure;
      } };
    },
    activity: {
      busyCounts,
      hasUnquiescedWork: profileId => {
        const resource = resources.get(profileId), entry = resource?.ordinary;
        if (entry === undefined) {
          const cold = coldLogouts.get(profileId);
          if (cold === undefined) throw new Error("profile-resource-custody-unavailable");
          if (cold.state === "failed") throw cold.error;
          return cold.state !== "ready" || cold.busy !== false;
        }
        if (entry.activity === undefined) throw new Error("profile-resource-custody-unavailable");
        if (entry.preparation?.state === "failed") throw entry.preparation.error;
        if (entry.logout !== undefined) return entry.preparation?.state !== "ready" || entry.logout.busy !== false;
        return entry.activity.hasUnquiescedWork(profileId) || entry.preparation?.state !== "ready";
      },
      requestCancellation: profileId => {
        const entry = resources.get(profileId)?.ordinary;
        if (entry?.activity === undefined) {
          if (coldLogouts.has(profileId)) return;
          throw new Error("profile-resource-custody-unavailable");
        }
        if (entry.state === "open") entry.state = "closing";
        entry.activity.requestCancellation(profileId);
      },
    },
    closeStorage: (profileId, admission) => {
      const resource = resources.get(profileId), settlement = resource?.settlement;
      if (settlement?.admission === admission) {
        return;
      }
      const entry = resource?.ordinary;
      if (entry === undefined || entry.admission !== admission) {
        if (entry?.context !== undefined && entry.state !== "closed") throw new RuntimeCustodyUncertainError([new Error("profile-resource-owner-mismatch")]);
        return;
      }
      if (entry.context !== undefined && entry.state !== "closed") {
        if (entry.preparation?.state === "failed") throw new RuntimeCustodyUncertainError([entry.preparation.error]);
        if (entry.preparation?.state !== "ready") throw new RuntimeCustodyUncertainError([new Error("profile-account-closure-unproved")]);
        try { entry.context.database.close(); }
        catch (error) { throw new RuntimeCustodyUncertainError([error]); }
        entry.state = "closed";
      }
    },
  });
  const assertCurrent = (token: string): void => withOperationProof(() => {
    const available = session.prepareCurrentStorage(token);
    if (available.state !== "available") throw new ProfileSessionRefusedError(available.code);
    const entry = resources.get(available.profileId)?.ordinary;
    if (entry === undefined || entry.state !== "open" || entry.preparation !== undefined) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
    entry.admission.assertProfileRuntime();
    const selected = captureSelectedProfileStorage(machine);
    if (selected.profileId !== available.profileId || selected.epoch !== available.epoch) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
  });
  const beginClose = (purpose: "logout" | "shutdown" = "logout"): void => {
    closePurpose = purpose;
    let initializationFailure: { error: unknown } | undefined;
    for (const [profileId, entry] of resources) {
      const ordinary = entry.ordinary;
      if (ordinary?.context === undefined || ordinary.state !== "open") continue;
      try { if (ordinary.activity === undefined || ordinary.inventory === undefined) initializeOwners(profileId, ordinary.admission); }
      catch (error) { initializationFailure = { error }; break; }
    }
    for (const { ordinary } of resources.values()) {
      if (ordinary === undefined || ordinary.state === "closed") continue;
      ordinary.state = "closing";
      // A slow custody read must not advance the generation it just observed.
      if (purpose === "shutdown") ordinary.context?.attachSlowOperations({ emit: event => appendLocalDebug({
        stateRoot: ordinary.admission.stateRoot, build: buildVersion(), now: input.clock.now(), event: { ...event, category: "boot", pinned: false },
      }) });
    }
    if (initializationFailure !== undefined) throw new RuntimeCustodyUncertainError([initializationFailure.error]);
    try {
      for (const [profileId, entry] of resources) {
        const ordinary = entry.ordinary;
        if (ordinary?.context === undefined || ordinary.state === "closed") continue;
        if (ordinary.activity === undefined) throw new Error("profile-resource-custody-unavailable");
        if (purpose === "shutdown" && ordinary.logout === undefined) ordinary.activity.requestShutdown(profileId);
        else ordinary.activity.requestCancellation(profileId);
      }
    } catch (error) { throw new RuntimeCustodyUncertainError([error]); }
  };
  /** Proves the held drain idle, or records it busy with its admission hold kept and refuses with its counts. */
  const settleLogoutDrain = (entry: Owned, profileId: string, epoch: number, commandId: string): void => {
    entry.admission.assertProfileRuntime();
    const current = machine.readProfileRegistry();
    if (current.sessionGeneration !== epoch || current.activeProfileId !== profileId) throw new Error("profile-logout-drain-owner-changed");
    const heldAdmission = entry.context!.database.authority.runs.admission();
    if (heldAdmission.state !== "draining" || heldAdmission.commandId !== commandId) throw new Error("profile-logout-admission-changed");
    const counts = entry.activity!.busyCounts(profileId);
    if (counts !== undefined) {
      // The session stays usable while its admission hold keeps new work out; the next log out proves idle again.
      entry.logoutDrain = { state: "busy", epoch, commandId }; entry.state = "open";
      throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED", { busyCounts: counts });
    }
    entry.logoutDrain = { state: "ready", epoch, commandId, custody: entry.context!.database.readProfileResourceCustody() }; entry.state = "closing";
  };
  return Object.freeze({ session, beginClose, busyCounts,
    /** A log out whose drain found counted work: its admission hold is kept and the session is not revoked. */
    logoutHeld: (profileId: string): boolean => resources.get(profileId)?.ordinary?.logoutDrain?.state === "busy",
    async drainForLogout(token: string): Promise<void> {
      const available = session.prepareCurrentStorage(token);
      if (available.state !== "available") throw new ProfileSessionRefusedError(available.code);
      const selected = captureSelectedProfileStorage(machine);
      const profileId = selected.profileId, held = resources.get(profileId)?.ordinary;
      if (held === undefined) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
      if (held.logoutDrain !== undefined) {
        if (held.logoutDrain.epoch !== selected.epoch) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
        if (held.logoutDrain.state === "failed") throw held.logoutDrain.error;
        if (held.logoutDrain.state === "pending") await held.logoutDrain.completion;
        // A busy drain keeps its admission hold; only the idle proof runs again.
        if (held.logoutDrain.state === "busy") settleLogoutDrain(initializeOwners(profileId, held.admission), profileId, selected.epoch, held.logoutDrain.commandId);
        return;
      }
      assertCurrent(token);
      const entry = initializeOwners(profileId, held.admission), epoch = selected.epoch;
      entry.state = "closing";
      let admissionHeld = false;
      const completion = (async () => {
        const commandId = randomUUID();
        entry.context!.database.withAuthorityTransaction(repositories => {
          const runtime = repositories.runtimeConfig.get();
          if (runtime === undefined) throw new Error("application-runtime-unavailable");
          repositories.runs.holdAdmission({ commandId, runtimeGeneration: runtime.generation, reason: "logout" });
        });
        admissionHeld = true;
        entry.activity!.requestCancellation(profileId);
        await entry.activity!.awaitCancellation();
        const lifetime = machine.lifetime;
        if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("profile-logout-controller-required");
        await lifetime.awaitOwnedChildrenClosed();
        await entry.context!.account.signOut();
        await entry.context!.account.close();
        settleLogoutDrain(entry, profileId, epoch, commandId);
      })().catch((error: unknown) => {
        if (entry.logoutDrain?.state === "busy") throw error;
        if (!admissionHeld && error instanceof AuthorityWriterBusyError) {
          // A held writer lock refuses before the hold is written, so nothing changed and the log out can retry.
          delete entry.logoutDrain; entry.state = "open";
          throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED");
        }
        if (hasUnprovedSourceClosure(error)) { machine.retainSourceClosure(error); entry.admission.retainSourceClosure(error); }
        const failure = error instanceof RuntimeCustodyUncertainError ? error : new RuntimeCustodyUncertainError([error]);
        entry.logoutDrain = { state: "failed", epoch, error: failure };
        throw failure;
      });
      entry.logoutDrain = { state: "pending", epoch, completion };
      await completion;
    },
    assertMachineOwner(admission: RuntimeAdmission): void { if (admission !== machine) throw new Error("profile-machine-owner-mismatch"); machine.assertLive(); },
    assertCurrent,
    selectedContext(token: string): Context { assertCurrent(token); return contextFor(); },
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
    bindSupervisor(token: string, supervisor: Supervisor): void {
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
        pendingLogout(profileId, entry);
        return;
      }
      const lifetime = machine.lifetime;
      if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("profile-exit-controller-required");
      reconcileExitedWorker({ machine, admission: owner, database: entry.context.database,
        lifecycle: new RunRecordService({ database: entry.context.database, clock: input.clock, ids: { uuid: randomUUID }, publishQueued: () => { throw new Error("profile custody cannot enqueue runs"); } }),
        clock: input.clock, workerId: member.workerId, lock: lifetime });
    },
    async awaitClosurePreparation(profileId: string): Promise<void> {
      const cold = coldLogouts.get(profileId);
      if (cold !== undefined) {
        await cold.completion;
        if (cold.state !== "ready") {
          if (cold.error instanceof Error) throw cold.error;
          throw new Error("profile-logout-cold-closure-unproved", { cause: cold.error });
        }
        return;
      }
      const resource = resources.get(profileId), entry = resource?.ordinary;
      if (entry?.context !== undefined && entry.state !== "closed") prepareClosure(profileId);
      if (entry?.preparation?.state === "pending") await entry.preparation.completion;
      if (entry?.preparation?.state === "failed") throw entry.preparation.error;
      if (entry?.preparation?.state !== "ready") {
        const activity = entry?.activity;
        if (activity !== undefined) logDrainRefusal(machine.stateRoot, () => activity.busyReason(profileId), input.clock);
        throw new Error("profile-work-drain-unproved");
      }
    },
    async close(purpose: "logout" | "shutdown" = closePurpose): Promise<void> {
      beginClose(purpose);
      for (const cold of coldLogouts.values()) {
        try { await cold.completion; }
        catch (error) { if (hasUnprovedSourceClosure(error)) throw error; }
      }
      try { await session.closeOnboarding(); }
      catch (error) { throw new RuntimeCustodyUncertainError([error]); }
      for (const [profileId, entry] of resources) {
        const ordinary = entry.ordinary;
        if (ordinary?.context === undefined || ordinary.state === "closed") continue;
        prepareClosure(profileId);
        if (ordinary.preparation?.state === "pending") {
          try { await ordinary.preparation.completion; }
          catch (error) { throw new RuntimeCustodyUncertainError([error]); }
        }
        if (ordinary.preparation?.state === "failed") throw new RuntimeCustodyUncertainError([ordinary.preparation.error]);
        if (ordinary.preparation?.state !== "ready") throw new RuntimeCustodyUncertainError([new Error("profile-resource-closure-unproved")]);
        try { ordinary.context.database.close(); ordinary.state = "closed"; }
        catch (error) { throw new RuntimeCustodyUncertainError([error]); }
      }
      try {
        session.close();
      } catch (error) { throw new RuntimeCustodyUncertainError([error]); }
    },
  });
}
