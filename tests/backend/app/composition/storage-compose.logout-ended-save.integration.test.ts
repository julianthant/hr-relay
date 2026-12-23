import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it, vi } from "vitest";
import { composeProfileRuntime } from "../../../../src/backend/app/composition/profile-runtime.js";
import { createProfileSessionPorts } from "../../../../src/backend/profiles/profile-session.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { createCredentialStore } from "../../../../src/backend/storage/configuration/credential-store.js";
import type { ProfileBusyCounts } from "../../../../src/models/profiles/public-profile.js";
import { WRITE_FIXTURE_RUN_ID, WRITE_FIXTURE_WORKFLOW_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { registerBoundFixtureWorker } from "../../../support/helpers/synthetic-database-admission.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";

const world = createParkedWriteRoundTripTestWorld();
afterEach(world.cleanup);

const ONE_SAVE: ProfileBusyCounts = { runs: 0, writes: 1, duo: 0, artifacts: 0, children: 0, commands: 0 };
const refusedSignOut = { name: "ProfileSessionRefusedError", code: "PROFILE_LOGOUT_BLOCKED", busyCounts: ONE_SAVE };

async function markedAsFailed() {
  const harness = await world.roundTrip();
  await harness.park();
  const { runs } = harness.database.authority;
  const intent = world.parkedIntent(harness.database);
  const waiting = runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(intent.status === "parked" && waiting?.lifecycle.state === "parked-write");
  const command = world.resolutionCommand("fail-read-back", { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: waiting.version,
    writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
  assert.equal(harness.kernel.execute(command).state, "applied");
  assert.deepEqual((await harness.resume()).outcomes, []);
  harness.world.events.length = 0;
  const kept = ({ authority }: Pick<AuthorityDatabase, "authority">) => {
    const run = authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed" && run.lifecycle.failureId !== undefined);
    const save = authority.writeIntents.get(intent.writeIntentId);
    assert.equal(save?.status, "parked");
    const failure = authority.failures.get(run.lifecycle.failureId);
    assert.equal(failure?.code, "RUN_READ_BACK_FAILED");
    const attempts = authority.writeAttempts.listByIntent(intent.writeIntentId);
    assert.equal(attempts.length, 1);
    const answer = authority.commands.get(command.commandId);
    assert.ok(answer);
    const timeline = authority.timelineEvents.page({ runId: WRITE_FIXTURE_RUN_ID });
    assert.ok(timeline.length > 0);
    return { run, save, failure, attempts, answer, timeline, result: authority.runResults.get(WRITE_FIXTURE_RUN_ID) };
  };
  return { harness, kept, failureId: kept(harness.database).failure?.failureId };
}

type Marked = Awaited<ReturnType<typeof markedAsFailed>>;

function changeStoredFailure({ harness, failureId }: Marked) {
  assert.ok(failureId);
  using raw = new DatabaseSync(harness.profile.path);
  const guard = raw.prepare("SELECT sql FROM sqlite_schema WHERE name = 'run_failures_evidence'").get();
  assert.ok(typeof guard?.sql === "string");
  const code = "RUN_CRASH_WRITE_UNRESOLVED";
  raw.exec("BEGIN; DROP TRIGGER run_failures_evidence");
  assert.equal(raw.prepare("UPDATE run_failures SET code = ?, payload_json = json_set(payload_json, '$.code', ?) WHERE id = ?")
    .run(code, code, failureId).changes, 1);
  raw.exec(guard.sql);
  raw.exec("COMMIT");
}

function signedIn({ harness: { database, profile, clock } }: Marked, whileStopping = () => {}) {
  database.close();
  const runtime = composeProfileRuntime({ admission: profile.machine, clock, hostFacts: { primaryDisplay: null } });
  const at = clock.now().toISOString();
  const signIn = () => {
    const active = runtime.storage.session.openInstallationPerson({ at });
    assert.ok(active.state === "active", JSON.stringify(active));
    return { active, context: runtime.storage.selectedContext(active.token) };
  };
  const { active, context } = signIn();
  const stopAll = vi.fn(async () => {
    whileStopping();
    return [];
  });
  runtime.activity.beginSupervisorConstruction(active.token);
  runtime.activity.bindSupervisor(active.token, { snapshot: () => [], stopAll });
  const signOut = async () => {
    await runtime.logout.drainForLogout(active.token);
    const pending = runtime.storage.settlement.beginErasure(active.token, { at });
    assert.ok(pending.state === "cancelling" && pending.operationId !== undefined, JSON.stringify(pending));
    await runtime.logout.awaitClosurePreparation(active.profileId);
    assert.equal(runtime.storage.settlement.resumeLogout(pending.operationId).state, "signed-out");
  };
  return { runtime, active, context, signIn, signOut, stopAll };
}

async function assertLaterRunStops({ harness }: Marked) {
  const { profile, clock } = harness;
  const { database, enqueue, resume } = harness.restart();
  const config = database.authority.runtimeConfig.get();
  assert.ok(config);
  database.authority.runtimeConfig.activate({ settingsRevision: config.settingsRevision, settingsFingerprint: config.settingsFingerprint,
    configSnapshotId: config.configSnapshotId, configFingerprint: config.configFingerprint, activatedAt: clock.now().toISOString() });
  for (const { workerId } of database.authority.workerSlots.active(WRITE_FIXTURE_WORKFLOW_ID)) {
    registerBoundFixtureWorker({ database, path: profile.path, workerId, clock });
  }
  const later = randomUUID();
  enqueue(later, 2);
  const [outcome] = (await resume()).outcomes;
  assert.ok(outcome?.state === "failed" && outcome.runId === later, JSON.stringify(outcome));
  assert.deepEqual(harness.world.events, []);
  return database;
}

it("signs out after Mark as failed and keeps the save, its evidence and the run, which still stop a later run", async () => {
  const marked = await markedAsFailed();
  const { kept } = marked;
  const { runtime, context, signIn, signOut } = signedIn(marked);
  const before = kept(context.database);

  await signOut();

  const again = signIn();
  assert.deepEqual(kept(again.context.database), before);
  await runtime.logout.close();
  again.context.admission.release();
  assert.deepEqual(kept(await assertLaterRunStops(marked)), before);
});

it("refuses the sign-out before stopping any work when the stored proof does not match", async () => {
  const marked = await markedAsFailed();
  changeStoredFailure(marked);
  const { runtime, active, context, stopAll } = signedIn(marked);
  const saves = context.database.authority.writeIntents.listParked();

  await assert.rejects(runtime.logout.drainForLogout(active.token), refusedSignOut);

  assert.equal(context.database.authority.runs.admission().state, "open");
  assert.equal(stopAll.mock.calls.length, 0);
  assert.deepEqual(context.database.authority.writeIntents.listParked(), saves);
  assert.deepEqual(runtime.storage.settlement.logoutOperations(), []);
  await context.account.close();
  context.database.close();
  context.admission.release();
});

it("refuses an account deletion over the save that a sign-out accepts", async () => {
  const marked = await markedAsFailed();
  const { runtime, active, context, signOut, stopAll } = signedIn(marked);
  const before = marked.kept(context.database);
  const boundary = { close: vi.fn(async () => {}), commit: vi.fn(() => () => {}) };

  await assert.rejects(runtime.logout.drainForLogout(active.token, boundary), refusedSignOut);

  assert.equal(context.database.authority.runs.admission().state, "open");
  assert.deepEqual([stopAll, boundary.close, boundary.commit].map(({ mock }) => mock.calls.length), [0, 0, 0]);
  assert.deepEqual(marked.kept(context.database), before);
  await signOut();
  await runtime.logout.close();
});

it("refuses an account deletion when the save ends as failed while work stops, and can still sign out", async () => {
  const marked = await markedAsFailed();
  const { runtime, active, context, signOut, stopAll } = signedIn(marked);
  const { custody } = context.database;
  const facts = custody.readProfileResourceCustody();
  const boundary = { close: vi.fn(async () => {}), commit: vi.fn(() => () => {}) };
  const beforeStop = vi.spyOn(custody, "readProfileResourceCustody").mockReturnValueOnce({ ...facts, writeIntents: [] });

  await assert.rejects(runtime.logout.drainForLogout(active.token, boundary), refusedSignOut);

  beforeStop.mockRestore();
  assert.equal(stopAll.mock.calls.length, 1);
  assert.deepEqual([boundary.close, boundary.commit].map(({ mock }) => mock.calls.length), [0, 0]);
  assert.equal(runtime.logout.logoutHeld(active.profileId), true);
  await signOut();
  await runtime.logout.close();
});

async function interruptedSignOut({ harness }: Marked) {
  const { profile, database: ended, clock } = harness;
  const at = clock.now().toISOString();
  ended.close();
  const ports = createProfileSessionPorts({ machineRoot: profile.machine.stateRoot, admission: profile.machine,
    activity: { hasUnquiescedWork: () => true },
    prepareLogout: () => ({ source: database.logout.capturePendingLogoutSource(), intentFailed(error: unknown): never {
      throw error;
    } }) });
  const active = ports.session.openInstallationPerson({ at });
  assert.ok(active.state === "active", JSON.stringify(active));
  const owner = profile.machine.profiles.admitProfile(active.profileId);
  const database = AuthorityDatabase.open(owner, { path: profile.path, busyTimeoutMs: 250, migrationOwner: "unit-test" },
    { clock, credentials: createCredentialStore({ admission: owner, stateRoot: owner.stateRoot }) });
  assert.equal(ports.settlement.beginErasure(active.token, { at }).state, "cancelling");
  const [pending] = ports.settlement.logoutOperations();
  assert.ok(pending);
  ports.session.close();
  database.close();
  owner.release();
  await profile.closeController();

  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const machine = acquireEntrypointAdmission(profile.workspace, "exclusive", lifetime);
  const runtime = composeProfileRuntime({ admission: machine, clock, hostFacts: { primaryDisplay: null } });
  const { settlement, session } = runtime.storage;
  assert.equal(settlement.resumeLogout(pending.operationId).state, "cancelling");
  await runtime.logout.awaitClosurePreparation(active.profileId);
  return { busyCounts: () => runtime.logout.busyCounts(active.profileId), resume: () => settlement.resumeLogout(pending.operationId).state,
    signIn() {
      const again = session.openInstallationPerson({ at });
      assert.ok(again.state === "active", JSON.stringify(again));
      return runtime.storage.selectedContext(again.token).database;
    },
    async close() {
      await runtime.logout.close();
      machine.release();
      await lifetime.close();
    } };
}

it("finishes an interrupted sign-out from the stopped database and keeps the save marked as failed", async () => {
  const marked = await markedAsFailed();
  const before = marked.kept(marked.harness.database);
  const stopped = await interruptedSignOut(marked);
  try {
    assert.equal(stopped.busyCounts(), undefined);
    assert.equal(stopped.resume(), "signed-out");
    assert.deepEqual(marked.kept(stopped.signIn()), before);
  } finally {
    await stopped.close();
  }
});

it("keeps an interrupted sign-out unfinished when the stopped database does not prove the save", async () => {
  const marked = await markedAsFailed();
  changeStoredFailure(marked);
  const stopped = await interruptedSignOut(marked);
  try {
    assert.deepEqual(stopped.busyCounts(), ONE_SAVE);
    assert.notEqual(stopped.resume(), "signed-out");
  } finally {
    await stopped.close();
  }
});
