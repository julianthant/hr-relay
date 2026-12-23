import { composeHistoricalRuntime } from "../../../support/helpers/backend/historical-runtime.js";
import { fixturePerson } from "../../../support/helpers/backend/historical-profile.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { it, vi } from "vitest";
import { composeProfileRuntime } from "../../../../src/backend/app/composition/profile-runtime.js";
import { RuntimeCustodyUncertainError } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { ProfileSessionRefusedError } from "../../../../src/backend/profiles/profile-errors.js";
import { AuthorityWriterBusyError } from "../../../../src/backend/storage/sqlite/authority-errors.js";
import { createProfileRegistry } from "../../../../src/backend/profiles/registry.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { IsoInstantSchema } from "../../../../src/rules/identity/ids.js";
import { createBoundProfileFixture, syntheticOnboardingDuo } from "../../../support/helpers/admission-fixture.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { createChatGptCredentialRepository, type ChatGptCredentialRecord } from "../../../../src/backend/storage/configuration/chatgpt-credential-repository.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { stopSyntheticDatabaseWorkers } from "../../../support/helpers/synthetic-database-admission.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";

async function fixture(drain: () => Promise<void> = async () => undefined) {
  const profile = await createBoundProfileFixture({ sharedMachine: true }), clock = manualClock(new Date("2026-11-04T12:00:00Z"));
  const runtime = composeProfileRuntime({ admission: profile.machine, clock, hostFacts: { primaryDisplay: null } });
  const active = runtime.storage.session.openInstallationPerson({ at: clock.now().toISOString() });
  assert.equal(active.state, "active"); if (active.state !== "active") throw new Error("genuine fixture session required");
  const context = runtime.storage.selectedContext(active.token);
  runtime.activity.beginSupervisorConstruction(active.token); runtime.activity.bindSupervisor(active.token, { snapshot: () => [], stopAll: async () => { await drain(); return []; } });
  return { profile, clock, runtime, active, context, logout: () => runtime.storage.settlement.beginErasure(active.token, { at: clock.now().toISOString() }),
    async close(unproved = false) {
      try { await runtime.logout.close(); }
      catch (error) { if (!unproved) throw error; assert.ok(error instanceof RuntimeCustodyUncertainError); }
      finally { await context.account.close(); context.database.close(); context.admission.release(); await profile.close(); }
    } };
}

function blocked(error: unknown): boolean {
  assert.ok(error instanceof ProfileSessionRefusedError); assert.equal(error.code, "PROFILE_LOGOUT_BLOCKED"); return true;
}

it("refuses synchronous revocation without a completed controller drain", async () => {
  const f = await fixture();
  try {
    const before = f.profile.machine.readProfileRegistry();
    assert.throws(f.logout, blocked);
    assert.deepEqual(f.profile.machine.readProfileRegistry(), before);
    assert.deepEqual(f.runtime.storage.settlement.logoutOperations(), []);
    assert.equal(f.context.database.authority.runs.admission().state, "open");
  } finally { await f.close(); }
});

it("refuses a log out that meets a held writer lock before its hold as a retryable wait, then drains once the lock is released", async () => {
  const f = await fixture();
  const transaction = f.context.database.withAuthorityTransaction.bind(f.context.database);
  let locked = true;
  const spy = vi.spyOn(f.context.database, "withAuthorityTransaction").mockImplementation((...args: Parameters<typeof transaction>) => {
    if (locked && String(args[0]).includes("holdAdmission")) throw new AuthorityWriterBusyError({ cause: new Error("database is locked") });
    return transaction(...args);
  });
  try {
    await assert.rejects(f.runtime.logout.drainForLogout(f.active.token), { name: "ProfileSessionRefusedError", code: "PROFILE_LOGOUT_BLOCKED", busyCounts: undefined });
    assert.equal(f.context.database.authority.runs.admission().state, "open");
    assert.equal(f.runtime.logout.logoutHeld(f.active.profileId), false);
    assert.equal(f.runtime.storage.selectedContext(f.active.token), f.context);
    locked = false;
    await f.runtime.logout.drainForLogout(f.active.token);
    const result = f.logout(); assert.equal(result.state, "cancelling");
    if (result.state !== "cancelling" || result.operationId === undefined) throw new Error("completed drain must admit logout");
    await f.runtime.logout.awaitClosurePreparation(f.active.profileId);
    assert.equal(f.runtime.storage.settlement.resumeLogout(result.operationId).state, "signed-out");
  } finally { spy.mockRestore(); await f.close(); }
});

it("joins repeated drains and publishes exactly one revocation only after command and worker closure", async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(); let stops = 0, cancellations = 0, busy = true;
  const f = await fixture(async () => { stops++; entered.resolve(); await release.promise; });
  f.runtime.activity.registerCommandActivity(f.active.token, { hasUnquiescedWork: () => busy,
    requestCancellation() { cancellations++; }, awaitCancellation: () => release.promise.then(() => { busy = false; }) });
  try {
    const first = f.runtime.logout.drainForLogout(f.active.token), second = f.runtime.logout.drainForLogout(f.active.token); await entered.promise;
    assert.equal(f.profile.machine.readProfileRegistry().sessionGeneration, f.active.epoch);
    assert.throws(f.logout, { code: "PROFILE_LOGOUT_BLOCKED", busyCounts: { runs: 0, writes: 0, duo: 0, artifacts: 0, children: 0, commands: 1 } });
    assert.equal(f.runtime.storage.settlement.logoutOperations().length, 0);
    assert.equal(f.context.database.authority.runs.admission().state, "draining");
    release.resolve(); await Promise.all([first, second]); await f.runtime.logout.drainForLogout(f.active.token);
    const result = f.logout(); assert.equal(result.state, "cancelling");
    if (result.state !== "cancelling" || result.operationId === undefined) throw new Error("completed drain must admit logout");
    assert.equal(f.profile.machine.readProfileRegistry().sessionGeneration, f.active.epoch + 1);
    await f.runtime.logout.awaitClosurePreparation(f.active.profileId);
    assert.equal(f.runtime.storage.settlement.resumeLogout(result.operationId).state, "signed-out");
    assert.equal(f.runtime.storage.settlement.resumeLogout(result.operationId).state, "signed-out");
    assert.equal(f.profile.machine.readProfileRegistry().sessionGeneration, f.active.epoch + 1);
    assert.equal(stops, 1); assert.equal(cancellations, 1);
    assert.throws(() => f.context.admission.assertProfileRuntime());
  } finally { release.resolve(); await f.close(); }
});

it("rejects a changed native custody snapshot after the drain without publishing logout", async () => {
  const f = await fixture();
  try {
    await f.runtime.logout.drainForLogout(f.active.token);
    const at = f.clock.now().toISOString();
    f.context.database.authority.notifications.create({ notificationId: randomUUID(), actorId: "local-operator", dedupeFingerprint: "e".repeat(64), trigger: "failed", channel: "ping",
      status: "unread", snooze: { state: "not-snoozed" }, title: "Fixture notice", summary: "Changed after drain", links: [{ kind: "run", runId: randomUUID() }],
      count: 1, lastSeenAt: at, version: 1, createdAt: at, updatedAt: at });
    assert.throws(f.logout, blocked);
    assert.deepEqual(f.runtime.storage.settlement.logoutOperations(), []);
    assert.equal(f.profile.machine.readProfileRegistry().sessionGeneration, f.active.epoch);
    assert.equal(f.context.database.authority.runs.admission().state, "draining");
  } finally { await f.close(); }
});

it("retains the original failed worker closure and current epoch without repeating drainage", async () => {
  const primary = new Error("fixture browser closure unproved"); let stops = 0;
  const f = await fixture(async () => { stops++; throw primary; });
  try {
    let failure: unknown;
    await assert.rejects(f.runtime.logout.drainForLogout(f.active.token), error => { failure = error; assert.ok(error instanceof RuntimeCustodyUncertainError); return true; });
    await assert.rejects(f.runtime.logout.drainForLogout(f.active.token), error => error === failure);
    const contains = (error: unknown): boolean => error === primary || error instanceof AggregateError && error.errors.some(contains);
    assert.ok(contains(failure)); assert.equal(stops, 1); assert.throws(f.logout, blocked);
    assert.equal(f.profile.machine.readProfileRegistry().sessionGeneration, f.active.epoch);
    assert.deepEqual(f.runtime.storage.settlement.logoutOperations(), []);
    f.context.admission.assertProfileRuntime();
    f.profile.lifetime.assertHeld();
  } finally { await f.close(true); }
});

it("does not accept a changed session epoch while its drain is awaiting closure", async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const f = await fixture(async () => { entered.resolve(); await release.promise; });
  try {
    const drain = f.runtime.logout.drainForLogout(f.active.token); await entered.promise;
    createProfileRegistry(f.profile.machine).advanceSession(null); release.resolve();
    await assert.rejects(drain, RuntimeCustodyUncertainError);
    assert.equal(f.profile.machine.readProfileRegistry().sessionGeneration, f.active.epoch + 1);
    assert.deepEqual(f.runtime.storage.settlement.logoutOperations(), []);
    assert.throws(() => f.context.admission.assertProfileRuntime(), /profile-storage-claim-generation-changed/u);
  } finally { release.resolve(); await f.close(true); }
});

it("requires actual owned IPC child CLOSE after the supervisor acknowledgement", async () => {
  const f = await fixture(), reachedClose = Promise.withResolvers<void>();
  const child = spawn(process.execPath, ["-e", "process.on('message', () => process.send('ready'));"], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const closed = once(child, "close"), ready = once(child, "message");
  const awaitClosed = f.profile.lifetime.awaitOwnedChildrenClosed.bind(f.profile.lifetime);
  const observe = vi.spyOn(f.profile.lifetime, "awaitOwnedChildrenClosed").mockImplementation(() => { reachedClose.resolve(); return awaitClosed(); });
  try {
    await f.profile.lifetime.share(child); f.profile.lifetime.observeOwnedChildClosure(child); await ready;
    const drain = f.runtime.logout.drainForLogout(f.active.token); await reachedClose.promise;
    assert.throws(f.logout, blocked); assert.equal(f.profile.machine.readProfileRegistry().sessionGeneration, f.active.epoch);
    assert.deepEqual(f.runtime.storage.settlement.logoutOperations(), []);
    child.kill("SIGTERM"); await closed; await drain;
    f.profile.lifetime.assertOwnedChildClosed(child);
    const result = f.logout(); assert.equal(result.state, "cancelling");
    if (result.state !== "cancelling" || result.operationId === undefined) throw new Error("genuine close should admit logout");
    await f.runtime.logout.awaitClosurePreparation(f.active.profileId);
    assert.equal(f.runtime.storage.settlement.resumeLogout(result.operationId).state, "signed-out");
  } finally { child.kill("SIGKILL"); await closed; observe.mockRestore(); await f.close(); }
});

it("refuses a runtime-generation change that invalidates the owned new-run hold during drainage", async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const f = await fixture(async () => { entered.resolve(); await release.promise; });
  try {
    const drain = f.runtime.logout.drainForLogout(f.active.token); await entered.promise;
    const active = f.context.database.authority.runtimeConfig.get(); assert.ok(active);
    f.context.database.authority.runtimeConfig.activate({ settingsRevision: active.settingsRevision, settingsFingerprint: active.settingsFingerprint,
      configSnapshotId: active.configSnapshotId, configFingerprint: active.configFingerprint, activatedAt: f.clock.now().toISOString() });
    release.resolve();
    const contains = (error: unknown): boolean => error instanceof Error && error.message === "profile-logout-admission-changed"
      || error instanceof AggregateError && error.errors.some(contains);
    await assert.rejects(drain, contains);
    assert.equal(f.profile.machine.readProfileRegistry().sessionGeneration, f.active.epoch);
    assert.deepEqual(f.runtime.storage.settlement.logoutOperations(), []);
    assert.throws(f.logout, blocked);
  } finally { release.resolve(); await f.close(true); }
});

it("retains a genuine UNKNOWN submit and its exact attempt without revoking the profile or retrying", async () => {
  const world = createParkedWriteRoundTripTestWorld(), h = await world.roundTrip();
  let runtime: ReturnType<typeof composeProfileRuntime> | undefined, context: ReturnType<ReturnType<typeof composeProfileRuntime>["storage"]["selectedContext"]> | undefined;
  try {
    await h.park(); stopSyntheticDatabaseWorkers({ database: h.database, path: h.profile.path });
    const intent = world.parkedIntent(h.database); assert.equal(intent.status, "parked");
    if (intent.status !== "parked") throw new Error("actual sequencer must park its unknown submit");
    assert.equal(intent.parkedCode, "unknown");
    const run = h.database.authority.runs.get(intent.runId), attempt = h.database.authority.writeAttempts.get(intent.currentAttemptId);
    assert.equal(run?.lifecycle.state, "parked-write");
    h.database.close();
    runtime = composeProfileRuntime({ admission: h.profile.machine, clock: h.clock, hostFacts: { primaryDisplay: null } });
    const active = runtime.storage.session.openInstallationPerson({ at: h.clock.now().toISOString() });
    assert.equal(active.state, "active"); if (active.state !== "active") throw new Error("genuine retained profile required");
    context = runtime.storage.selectedContext(active.token);
    runtime.activity.beginSupervisorConstruction(active.token); runtime.activity.bindSupervisor(active.token, { snapshot: () => [], stopAll: async () => [] });
    const contains = (error: unknown): boolean => error instanceof ProfileSessionRefusedError && error.code === "PROFILE_LOGOUT_BLOCKED"
      && isDeepStrictEqual(error.busyCounts, { runs: 1, writes: 1, duo: 0, artifacts: 0, children: 0, commands: 0 })
      || error instanceof AggregateError && error.errors.some(contains);
    await assert.rejects(runtime.logout.drainForLogout(active.token), contains);
    assert.equal(h.profile.machine.readProfileRegistry().sessionGeneration, active.epoch);
    assert.deepEqual(runtime.storage.settlement.logoutOperations(), []);
    assert.deepEqual(world.parkedIntent(context.database), intent);
    assert.deepEqual(context.database.authority.writeAttempts.get(intent.currentAttemptId), attempt);
    assert.deepEqual(context.database.authority.runs.get(intent.runId), run);
    const held = runtime;
    assert.throws(() => held.storage.settlement.beginErasure(active.token, { at: h.clock.now().toISOString() }), blocked);
  } finally {
    if (runtime !== undefined) await assert.rejects(runtime.logout.close(), RuntimeCustodyUncertainError);
    if (context !== undefined) { await context.account.close(); context.database.close(); context.admission.release(); }
    await world.cleanup();
  }
});

async function signedInWithWaitingSave() {
  const world = createParkedWriteRoundTripTestWorld();
  const harness = await world.roundTrip();
  const { clock, profile } = harness;
  await harness.park();
  stopSyntheticDatabaseWorkers({ database: harness.database, path: profile.path });
  const intent = world.parkedIntent(harness.database);
  harness.database.close();
  const runtime = composeProfileRuntime({ admission: profile.machine, clock, hostFacts: { primaryDisplay: null } });
  const active = runtime.storage.session.openInstallationPerson({ at: clock.now().toISOString() });
  if (active.state !== "active") throw new Error("retained profile must open");
  const context = runtime.storage.selectedContext(active.token);
  const stops: string[] = [];
  runtime.activity.beginSupervisorConstruction(active.token);
  runtime.activity.bindSupervisor(active.token, {
    snapshot: () => [],
    stopAll: async reason => {
      stops.push(reason);
      return [];
    },
  });
  const close = async () => {
    await assert.rejects(runtime.logout.close(), RuntimeCustodyUncertainError);
    await context.account.close();
    context.database.close();
    context.admission.release();
    await world.cleanup();
  };
  return { world, intent, runtime, active, context, stops, close };
}

it("refuses account deletion over a waiting save before it holds admission, pauses a run or stops a worker", async () => {
  const f = await signedInWithWaitingSave();
  const { authority } = f.context.database;
  const effects: string[] = [];
  const deletion = {
    close: async () => {
      effects.push("log writer closed");
    },
    commit: () => {
      effects.push("intent published");
      return () => undefined;
    },
  };
  try {
    const config = authority.runtimeConfig.get();
    assert.ok(config);
    const queued = RunRecordSchema.parse({ ...QUEUED_RUN, envelope: { ...QUEUED_RUN.envelope, runId: randomUUID(), itemId: randomUUID(),
      configSnapshotId: config.configSnapshotId, configFingerprint: config.configFingerprint } });
    assert.equal(authority.runs.enqueue(queued).state, "inserted");
    const before = authority.runs.get(queued.envelope.runId);
    for (const attempt of ["first", "second"]) {
      await assert.rejects(f.runtime.logout.drainForLogout(f.active.token, deletion), { name: "ProfileSessionRefusedError", code: "PROFILE_LOGOUT_BLOCKED",
        busyCounts: { runs: 2, writes: 1, duo: 0, artifacts: 0, children: 0, commands: 0 } }, attempt);
      assert.equal(authority.runs.admission().state, "open", attempt);
      assert.deepEqual(authority.runs.get(queued.envelope.runId), before, attempt);
      assert.equal(f.runtime.logout.logoutHeld(f.active.profileId), false, attempt);
      assert.equal(f.runtime.storage.selectedContext(f.active.token), f.context, attempt);
    }
    assert.deepEqual([...f.stops, ...effects], []);
    assert.deepEqual(f.world.parkedIntent(f.context.database), f.intent);
    assert.deepEqual(f.runtime.storage.settlement.logoutOperations(), []);
  } finally { await f.close(); }
});

it("signs out with a never-claimed run kept paused for the next sign-in", async () => {
  const f = await fixture();
  try {
    const runtime = f.context.database.authority.runtimeConfig.get(); assert.ok(runtime);
    f.context.database.authority.runs.enqueue(RunRecordSchema.parse({ ...QUEUED_RUN, envelope: { ...QUEUED_RUN.envelope,
      configSnapshotId: runtime.configSnapshotId, configFingerprint: runtime.configFingerprint } }));
    await f.runtime.logout.drainForLogout(f.active.token);
    const result = f.logout();
    if (result.state !== "cancelling" || result.operationId === undefined) throw new Error("completed drain must admit logout");
    await f.runtime.logout.awaitClosurePreparation(f.active.profileId);
    assert.equal(f.runtime.storage.settlement.resumeLogout(result.operationId).state, "signed-out");
    const again = f.runtime.storage.session.openInstallationPerson({ at: f.clock.now().toISOString() });
    if (again.state !== "active") throw new Error("signed-out profile must sign in again");
    const run = f.runtime.storage.selectedContext(again.token).database.authority.runs.get(QUEUED_RUN.envelope.runId);
    assert.deepEqual([run?.lifecycle.state, run?.pause?.state], ["queued", "paused"]);
  } finally { await f.close(); }
});

it("forgets the signing-out person's ChatGPT account and leaves another person's untouched", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "logout-chatgpt-")));
  const clock = manualClock(new Date("2026-11-04T12:00:00Z"));
  const lifetime = await RuntimeLifetimeLock.acquire(0), machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  mkdirSync(join(workspace, rebuildRuntimeIsolation.processLockRoot), { recursive: true, mode: 0o700 });
  const runtime = composeHistoricalRuntime({ admission: machine, clock, hostFacts: { primaryDisplay: null }, onboardingDuo: syntheticOnboardingDuo() });
  const connected: ChatGptCredentialRecord = { schemaVersion: 1, revision: 1, hostId: `urn:uuid:${randomUUID()}`, clientId: "oaiapp_fixture",
    registration: { subject: "synthetic-subject", name: "Synthetic", email: "synthetic@example.com" },
    session: { accessToken: "synthetic-access", refreshToken: null, idToken: "synthetic-id", expiresAt: IsoInstantSchema.parse("2026-11-04T13:00:00.000Z"), earliestRefreshAt: null,
      scopes: ["openid"], usePlan: false, usage: "available" } };
  const repositoryFor = (token: string) => {
    const admission = runtime.storage.selectedContext(token).admission;
    return createChatGptCredentialRepository({ admission, stateRoot: admission.stateRoot });
  };
  const connect = (repository: ReturnType<typeof repositoryFor>) => repository.withLock(async transaction => { transaction.replace(connected, null); });
  const signUp = async (email: string) => {
    const active = await fixturePerson(machine, runtime.historical, { firstName: "Fixture", lastName: "Operator", email,
      password: "disposable-fixture-password", createdAt: clock.now().toISOString() });
    if (active.state !== "active") throw new Error("actual signup required"); return active;
  };
  const logOut = async (token: string, profileId: string) => {
    const pending = runtime.storage.settlement.beginErasure(token, { at: clock.now().toISOString() });
    if (pending.state !== "cancelling" || pending.operationId === undefined) throw new Error("actual logout required");
    await runtime.logout.awaitClosurePreparation(profileId);
    assert.equal(runtime.storage.settlement.resumeLogout(pending.operationId).state, "signed-out");
  };
  const peer = await createBoundProfileFixture();
  try {
    const other = peer.admission.profileBinding;
    const kept = createChatGptCredentialRepository({ admission: peer.admission, stateRoot: peer.stateRoot });
    await connect(kept);
    const otherFile = join(peer.stateRoot, "credentials", "chatgpt-account.json"), otherBytes = readFileSync(otherFile);
    const active = await signUp("fixture@ucsd.edu"), repository = repositoryFor(active.token); await connect(repository);
    let commandRunning = true;
    runtime.activity.registerCommandActivity(active.token, { hasUnquiescedWork: () => commandRunning,
      requestCancellation() {}, awaitCancellation: async () => {} });
    const blocked = runtime.storage.session.openInstallationPerson({ at: clock.now().toISOString() });
    assert.equal(blocked.state, "refused");
    if (blocked.state !== "refused") throw new Error("busy account switch must refuse");
    assert.equal(blocked.code, "PROFILE_TRANSITION_BLOCKED");
    assert.deepEqual(blocked.busyCounts, { runs: 0, writes: 0, duo: 0, artifacts: 0, children: 0, commands: 1 });
    assert.equal(runtime.logout.busyCounts(other.profileId), undefined);
    commandRunning = false;
    await runtime.logout.drainForLogout(active.token);
    const forgotten = repository.read(); assert.ok(forgotten);
    assert.deepEqual({ ...forgotten, hostId: connected.hostId }, { ...connected, revision: 2, clientId: null, registration: null, session: null });
    assert.notEqual(forgotten.hostId, connected.hostId);
    await logOut(active.token, active.profileId);
    assert.equal(readFileSync(otherFile).equals(otherBytes), true);
  } finally {
    await peer.close();
    await runtime.logout.close();
    machine.release();
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});
