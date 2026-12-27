import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, it, onTestFinished, vi } from "vitest";
import * as accountService from "../../../src/backend/accounts/chatgpt-account-service.js";
import { composeProfileSettings } from "../../../src/backend/app/composition/dashboard/settings.js";
import { assertProfileBrowserRoot, composeProfileClosureInventory } from "../../../src/backend/app/composition/profile-credential-inventory.js";
import { initializeRegisteredPersonStores } from "../../../src/backend/app/composition/startup-person-stores.js";
import { attachStorageSlowOperations, createSlowOperationEvents } from "../../../src/backend/app/composition/storage-compose.js";
import { composeProfileRuntime } from "../../../src/backend/profiles/profile-runtime.js";
import { createProfileSessionPorts } from "../../../src/backend/profiles/profile-session.js";
import type { RuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";
import { acquireEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { createChatGptCredentialRepository, forgotten } from "../../../src/backend/storage/configuration/chatgpt-credential-repository.js";
import { createCredentialStore } from "../../../src/backend/storage/configuration/credential-store.js";
import { accountDeletionRecorded, readAccountDeletionNotice, type AccountDeletionAttempt } from "../../../src/backend/storage/maintenance/interrupted-account-deletion.js";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import { RunRecordSchema } from "../../../src/models/run/record.js";
import { IsoInstantSchema } from "../../../src/rules/identity/ids.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { QUEUED_RUN } from "../../support/fixtures/phase1f-run-fixtures.js";
import { BOUND_FIXTURE_SIGN_IN, createBoundProfileFixture } from "../../support/helpers/admission-fixture.js";
import { chatGptFixture } from "../../support/helpers/chatgpt-account-fixtures.js";
import { runCloseInterleavings } from "../../support/helpers/interleaving-harness.js";

const signIn = { ...BOUND_FIXTURE_SIGN_IN, at: "2026-11-04T12:00:00.000Z" };

function runtimeFor(admission: RuntimeAdmission, effects: string[]) {
  return composeProfileRuntime({
    assertProfileBrowserRoot, composeProfileSettings, createSlowOperationEvents, attachStorageSlowOperations,
    composeProfileClosureInventory(input) {
      const inventory = composeProfileClosureInventory(input);
      return {
        prepare: inventory.prepare,
        async prepareShutdown() {
          effects.push("shutdown inventory started");
          await inventory.prepareShutdown();
          effects.push("shutdown inventory proved");
        },
      };
    },
  }, { admission, clock: manualClock(new Date(signIn.at)), hostFacts: { primaryDisplay: null } });
}

function recordAuthorityCommits(effects: string[], describe: (database: AuthorityDatabase) => string = () => "settlement committed") {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- the spy forwards the database receiver.
  const transaction = AuthorityDatabase.prototype.withAuthorityTransaction;
  const transacting = new WeakSet<AuthorityDatabase>();
  vi.spyOn(AuthorityDatabase.prototype, "withAuthorityTransaction").mockImplementation(function (this: AuthorityDatabase, work) {
    if (transacting.has(this)) return transaction.call(this, work);
    transacting.add(this);
    try {
      return transaction.call(this, repositories => {
        this.afterAuthorityCommit(() => effects.push(describe(this)));
        return work(repositories);
      });
    } finally { transacting.delete(this); }
  });
}

function recordAccountClosure(effects: string[]) {
  const createAccount = accountService.createChatGptAccountService;
  vi.spyOn(accountService, "createChatGptAccountService").mockImplementation(input => {
    const account = createAccount(input);
    return {
      ...account,
      async signOut(beforeRevocation) {
        effects.push("account sign-out started");
        const signedOut = await account.signOut(beforeRevocation);
        effects.push("account signed out");
        return signedOut;
      },
      async close() {
        effects.push("account closure started");
        await account.close();
        effects.push("account closed");
      },
    };
  });
}

function recordStoppedLogout(stopped: Awaited<ReturnType<AuthorityDatabase["logout"]["settlePendingLogout"]>>, effects: string[]) {
  effects.push("stopped custody proved");
  return {
    ...stopped,
    async complete() {
      effects.push("logout completion started");
      await stopped.complete();
      effects.push("logout completion published");
    },
    dispose() {
      stopped.dispose();
      effects.push("stopped custody released");
    },
  };
}

function signedInRuntime(machine: RuntimeAdmission, effects: string[]) {
  recordAccountClosure(effects);
  const runtime = runtimeFor(machine, effects), active = runtime.storage.session.openInstallationPerson(signIn);
  assert.equal(active.state, "active");
  const { database } = runtime.storage.selectedContext(active.token);
  const config = database.authority.runtimeConfig.get();
  assert.ok(config);
  const runId = QUEUED_RUN.envelope.runId;
  database.authority.runs.enqueue(RunRecordSchema.parse({ ...QUEUED_RUN, envelope: { ...QUEUED_RUN.envelope,
    configSnapshotId: config.configSnapshotId, configFingerprint: config.configFingerprint } }));

  const releaseActivity = Promise.withResolvers<void>(), workerStopped = Promise.withResolvers<void>();
  let commandPending = true;
  runtime.activity.registerCommandActivity(active.token, {
    hasUnquiescedWork: () => commandPending,
    requestCancellation: () => { effects.push("command cancellation requested"); },
    async awaitCancellation() {
      effects.push("command drain started");
      await releaseActivity.promise;
      commandPending = false;
      effects.push("command drained");
    },
  });
  runtime.activity.beginSupervisorConstruction(active.token);
  runtime.activity.bindSupervisor(active.token, {
    snapshot: () => [],
    async stopAll(reason) {
      effects.push(`supervisor stopping for ${reason}`);
      assert.equal(database.authority.runs.admission().state, "draining");
      assert.equal(database.authority.runs.get(runId)?.pause?.state, "paused");
      await Promise.resolve();
      effects.push("supervisor stopped");
      workerStopped.resolve();
      return [];
    },
  });
  recordAuthorityCommits(effects, committed => {
    if (committed !== database) return "settlement committed";
    const admission = database.authority.runs.admission();
    const hold = admission.state === "open" ? "open" : admission.hold;
    const pause = database.authority.runs.get(runId)?.pause?.state ?? "unpaused";
    return `committed ${hold} admission with ${pause} run`;
  });
  return { runtime, active, database, releaseActivity, workerStopped };
}

afterEach(() => vi.restoreAllMocks());

it("commits the logout hold and run pause before stopping supervision and settling logout", async () => {
  const profile = await createBoundProfileFixture({ sharedMachine: true }), effects: string[] = [];
  const { runtime, active, database, releaseActivity, workerStopped } = signedInRuntime(profile.machine, effects);
  const awaitChildren = profile.lifetime.awaitOwnedChildrenClosed.bind(profile.lifetime);
  vi.spyOn(profile.lifetime, "awaitOwnedChildrenClosed").mockImplementation(async () => {
    effects.push("checking owned child closure");
    await awaitChildren();
  });
  const capture = database.logout.capturePendingLogoutSource.bind(database);
  vi.spyOn(database.logout, "capturePendingLogoutSource").mockImplementation(() => {
    effects.push("logout source captured");
    return capture();
  });
  const settle = database.logout.settlePendingLogout.bind(database);
  vi.spyOn(database.logout, "settlePendingLogout").mockImplementation(async (...args) => {
    effects.push("warm settlement started");
    return recordStoppedLogout(await settle(...args), effects);
  });
  try {
    const draining = runtime.logout.drainForLogout(active.token);
    await Promise.race([workerStopped.promise, draining]);
    releaseActivity.resolve();
    await draining;
    const logout = runtime.storage.settlement.beginErasure(active.token, signIn);
    assert.equal(logout.state, "cancelling");
    assert.ok(logout.operationId);
    await runtime.logout.awaitClosurePreparation(active.profileId);
    assert.deepEqual(runtime.storage.settlement.resumeLogout(logout.operationId), { state: "signed-out" });
    assert.deepEqual(effects, [
      "committed logout admission with unpaused run", "command cancellation requested", "command drain started",
      "committed logout admission with paused run", "supervisor stopping for logout", "supervisor stopped", "command drained",
      "checking owned child closure", "account sign-out started", "logout source captured", "account signed out", "account closure started", "account closed",
      "logout source captured",
      "checking owned child closure", "warm settlement started", "checking owned child closure",
      "settlement committed", "stopped custody proved", "logout completion started", "logout completion published", "stopped custody released",
    ]);
  } finally {
    releaseActivity.resolve();
    try { await runtime.logout.close("shutdown"); }
    finally { await profile.close(); }
  }
});

it.each([
  { revocation: "not-needed", signedIn: false, recorded: "not-needed" },
  { revocation: "not-needed", signedIn: true, recorded: "local" },
  { revocation: "unconfirmed", signedIn: true, recorded: "unconfirmed" },
] as const)("records an Assistant disconnect as $recorded for the deletion", async ({ revocation, signedIn, recorded }) => {
  const createAccount = accountService.createChatGptAccountService;
  vi.spyOn(accountService, "createChatGptAccountService").mockImplementation(input => ({
    ...createAccount(input),
    async signOut(prepareBoundary) {
      const commit = await prepareBoundary?.();
      commit?.(revocation, signedIn);
      return { state: "signed-out", remoteRevocation: revocation };
    },
  }));
  const profile = await createBoundProfileFixture({ sharedMachine: true }), commits: string[] = [];
  const runtime = runtimeFor(profile.machine, []);
  try {
    const active = runtime.storage.session.openInstallationPerson(signIn);
    assert.equal(active.state, "active");
    runtime.storage.selectedContext(active.token);
    await runtime.logout.drainForLogout(active.token, { async close() {}, commit(assistant) {
      commits.push(assistant);
      return () => {};
    } });
    assert.deepEqual(commits, [recorded]);
  } finally {
    try { await runtime.logout.close("shutdown"); }
    finally { await profile.close(); }
  }
});

async function deletionDrain() {
  const profile = await createBoundProfileFixture({ sharedMachine: true });
  const runtime = runtimeFor(profile.machine, []);
  let busy = false;
  let attempt: AccountDeletionAttempt | undefined;
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    busy = false;
    attempt?.release();
    try { await runtime.logout.close("shutdown"); }
    finally { await profile.closeController(); }
  };
  onTestFinished(async () => {
    try { await stop(); }
    finally { await profile.close(); }
  });
  const provider = await chatGptFixture(profile.admission);
  await provider.cleanup();
  const createAccount = accountService.createChatGptAccountService;
  const factory = vi.spyOn(accountService, "createChatGptAccountService").mockImplementation(input => createAccount({ ...input, fetch: provider.transport }));
  const active = runtime.storage.session.openInstallationPerson(signIn);
  assert.equal(active.state, "active");
  const { admission } = runtime.storage.selectedContext(active.token);
  factory.mockRestore();
  const repository = createChatGptCredentialRepository({ admission, stateRoot: admission.stateRoot });
  runtime.activity.registerCommandActivity(active.token, {
    hasUnquiescedWork: () => busy,
    requestCancellation() {},
    async awaitCancellation() {},
  });
  const drain = (lateBusy: boolean, token = active.token) => runtime.logout.drainForLogout(token, {
    async close() { busy = lateBusy; },
    commit(assistant) {
      const prepared = profile.machine.machine.prepareProfileAccountDeletion(active.profileId, active.epoch, assistant);
      attempt = prepared;
      return settled => prepared.recordAssistant(settled);
    },
  });
  const refuse = async () => {
    await assert.rejects(drain(true), { code: "PROFILE_LOGOUT_BLOCKED" });
    assert.equal(runtime.logout.logoutHeld(active.profileId), true);
    assert.equal(accountDeletionRecorded(profile.workspace), false);
    busy = false;
  };
  const registration = { subject: "synthetic", name: "Synthetic", email: "synthetic@example.test" };
  await repository.withLock(async transaction => transaction.replace({
    schemaVersion: 1, revision: 1, hostId: "urn:uuid:00000000-0000-4000-8000-000000000001", clientId: "oaiapp_synthetic", registration, session: null,
  }, null));
  await refuse();
  const cleared = repository.read();
  assert.ok(cleared);
  assert.deepEqual([cleared.revision, cleared.registration, cleared.session, cleared.clientId], [2, null, null, null]);
  await refuse();
  assert.deepEqual(repository.read(), cleared);
  return {
    profileId: active.profileId,
    calls: provider.calls,
    async replace(status: number | null) {
      if (status !== null) provider.setRevocation(status);
      await repository.withLock(async transaction => {
        const fresh = forgotten(cleared);
        transaction.replace(status === null ? fresh : { ...fresh, clientId: "oaiapp_fresh", registration,
          session: { accessToken: "fixture-access", refreshToken: "fixture-refresh", idToken: "fixture-id", expiresAt: IsoInstantSchema.parse("2026-11-05T12:00:00.000Z"),
            earliestRefreshAt: null, scopes: [], usePlan: false, usage: "available" } }, cleared.revision);
      });
      await refuse();
      assert.equal(provider.calls.filter(call => call.url.endsWith("/revoke")).length, 0);
    },
    async withdraw() {
      await assert.rejects(drain(false, "stale"), { code: "PROFILE_SESSION_STALE" });
      await drain(false);
      assert.ok(attempt);
      await stop();
      const lifetime = await RuntimeLifetimeLock.acquire(0);
      try {
        await initializeRegisteredPersonStores(profile.workspace, lifetime, { primaryDisplay: null });
        const notice = readAccountDeletionNotice(join(profile.workspace, ".tracker", "control"));
        assert.equal(notice?.operationId, attempt.operationId);
        assert.equal(notice?.profileId, active.profileId);
        assert.equal(accountDeletionRecorded(profile.workspace), false);
        return notice?.assistant;
      } finally { await lifetime.close(); }
    },
  };
}

it.each([
  { status: null, expected: "not-needed" },
  { status: 200, expected: "confirmed" },
  { status: 503, expected: "unconfirmed" },
] as const)("keeps the cleared Assistant hint through busy retries and withdrawal while another profile reports $expected", async ({ status, expected }) => {
  const owner = await deletionDrain();
  const other = await deletionDrain();
  assert.notEqual(other.profileId, owner.profileId);
  await other.replace(status);
  assert.equal(await other.withdraw(), expected);
  assert.equal(other.calls.filter(call => call.url.endsWith("/revoke")).length, status === null ? 0 : 1);
  assert.equal(await owner.withdraw(), "local");
  assert.equal(owner.calls.length, 0);
});

it("commits cold logout settlement before publishing completion and releasing stopped custody", async () => {
  const profile = await createBoundProfileFixture(), effects: string[] = [];
  const clock = manualClock(new Date(signIn.at));
  try {
    const { session: seed, settlement } = createProfileSessionPorts({ machineRoot: profile.machine.stateRoot, admission: profile.machine, clock,
      activity: { hasUnquiescedWork: () => true },
      prepareLogout(_profileId, admission) {
        const credentials = createCredentialStore({ admission, stateRoot: admission.stateRoot });
        const database = AuthorityDatabase.open(admission, { path: profile.path, busyTimeoutMs: 250,
          migrationOwner: "cold-logout", openMode: "read-write" }, { clock, credentials });
        try {
          return { source: database.logout.capturePendingLogoutSource(), intentFailed(error: unknown): never { throw error; } };
        } finally { database.close(); }
      },
    });
    const pending = (() => {
      try {
        const active = seed.openInstallationPerson(signIn);
        assert.equal(active.state, "active");
        const logout = settlement.beginErasure(active.token, signIn);
        assert.equal(logout.state, "cancelling");
        assert.ok(logout.operationId);
        return { profileId: active.profileId, operationId: logout.operationId };
      } finally { seed.close(); }
    })();
    await profile.closeController();

    const lifetime = await RuntimeLifetimeLock.acquire(profile.lifetime.port);
    const machine = acquireEntrypointAdmission(profile.workspace, "shared", lifetime);
    const runtime = runtimeFor(machine, effects);
    try {
      recordAuthorityCommits(effects);
      const resume = AuthorityDatabase.stopped.resumePendingLogout.bind(AuthorityDatabase);
      vi.spyOn(AuthorityDatabase.stopped, "resumePendingLogout").mockImplementation(async (...args) => {
        effects.push("cold settlement started");
        return recordStoppedLogout(await resume(...args), effects);
      });
      assert.equal(runtime.storage.settlement.resumeLogout(pending.operationId).state, "cancelling");
      await runtime.logout.awaitClosurePreparation(pending.profileId);
      assert.deepEqual(runtime.storage.settlement.resumeLogout(pending.operationId), { state: "signed-out" });
      assert.deepEqual(effects, [
        "cold settlement started", "settlement committed", "stopped custody proved",
        "logout completion started", "logout completion published", "stopped custody released",
      ]);
    } finally {
      try { await runtime.logout.close("shutdown"); }
      finally { machine.release(); await lifetime.close(); }
    }
  } finally { await profile.close(); }
});

it("commits shutdown holds and drains commands before proving closure and closing storage", async () => {
  const profile = await createBoundProfileFixture({ sharedMachine: true }), effects: string[] = [];
  const { runtime, database, releaseActivity, workerStopped } = signedInRuntime(profile.machine, effects);
  const closeDatabase = database.close.bind(database);
  vi.spyOn(database, "close").mockImplementation(() => {
    closeDatabase();
    effects.push("profile storage closed");
  });
  try {
    const closing = runtime.logout.close("shutdown");
    await Promise.race([workerStopped.promise, closing]);
    releaseActivity.resolve();
    await closing;
    assert.deepEqual(effects, [
      "command cancellation requested", "command drain started", "committed shutdown admission with paused run",
      "supervisor stopping for shutdown", "supervisor stopped", "command drained", "account closure started", "account closed",
      "shutdown inventory started", "shutdown inventory proved", "profile storage closed",
    ]);
  } finally {
    releaseActivity.resolve();
    try { await runtime.logout.close("shutdown"); }
    finally { await profile.close(); }
  }
});

it("waits for an in-flight selected authority open so shutdown leaves no authority handle open", async () => {
  await runCloseInterleavings(async hold => {
    const profile = await createBoundProfileFixture({ sharedMachine: true }), effects: string[] = [];
    const runtime = runtimeFor(profile.machine, effects), active = runtime.storage.session.openInstallationPerson(signIn);
    assert.equal(active.state, "active");
    let opened: AuthorityDatabase | undefined, heldAtShutdown = false, shutdownStarted = false;
    const openObserved = AuthorityDatabase.openObserved.bind(AuthorityDatabase);
    const spy = vi.spyOn(AuthorityDatabase, "openObserved").mockImplementation(hold("openObserved", async (...args) => {
      const database = await openObserved(...args), close = database.close.bind(database);
      opened = database;
      effects.push("authority opened");
      vi.spyOn(database, "close").mockImplementation(() => { close(); effects.push("authority closed"); });
      return database;
    }));
    return {
      open: () => runtime.storage.prepareSelectedContext(active.token),
      async close() {
        shutdownStarted = true;
        await runtime.logout.close("shutdown");
        heldAtShutdown = opened !== undefined && !effects.includes("authority closed");
        effects.push("shutdown closed");
      },
      async stillHeld(opening) {
        if (heldAtShutdown || !effects.includes("authority closed")) return ["selected authority handle"];
        const preparing = opening.then(() => "composed", () => "refused");
        assert.equal(await preparing, "refused");
        assert.deepEqual(effects, ["authority opened", "authority closed", "shutdown closed"]);
        return [];
      },
      async dispose() {
        spy.mockRestore();
        try { if (!shutdownStarted) await runtime.logout.close("shutdown"); }
        finally {
          try { if (!effects.includes("authority closed")) opened?.close(); }
          finally { await profile.close(); }
        }
      },
    };
  });
});
