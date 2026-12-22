import { composeHistoricalRuntime } from "../../../support/helpers/backend/historical-runtime.js";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, it, vi } from "vitest";
import { z } from "zod";
import { composeProfileRuntime } from "../../../../src/backend/app/composition/profile-runtime.js";
import { type ProfileCommandActivity } from "../../../../src/backend/profiles/profile-runtime.js";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { requireLifecycleApplied, RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import type { WorkerMemberView } from "../../../../src/backend/runtime/workers/worker-pool.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { createDuoCredentialStore } from "../../../../src/backend/storage/configuration/duo-credential-store.js";
import { AuthorityWriterBusyError } from "../../../../src/backend/storage/sqlite/authority-errors.js";
import { createProfileRegistry } from "../../../../src/backend/profiles/registry.js";
import { DuoReenrolOperationSchema } from "../../../../src/models/profiles/profile.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { RunIdSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { finishProfileOnboarding, readAuthenticatedCredentialFixture, registerBoundProfile, rewriteAuthenticatedCredentialFixture, syntheticOnboardingDuo, unregisterBoundProfile, withFixtureUcpath } from "../../../support/helpers/admission-fixture.js";
import { runtimeLifetimeLock } from "../../../support/helpers/backend/runtime-lifetime.js";

const AT = "2026-10-21T12:00:00.000Z";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); syncBuiltinESMExports(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function stagedRuntime() {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "duo-reenrol-fence-")));
  const lifetime = await runtimeLifetimeLock();
  const clock = manualClock(new Date(AT));
  const machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  mkdirSync(join(workspace, rebuildRuntimeIsolation.processLockRoot), { recursive: true, mode: 0o700 });
  const runtime = composeHistoricalRuntime({ onboardingDuo: syntheticOnboardingDuo(), admission: machine, clock, hostFacts: { primaryDisplay: null } });
  let closed = false;
  const close = async () => { if (closed) return; closed = true; try { await runtime.logout.close("shutdown"); } finally { machine.release(); } };
  cleanups.push(async () => { try { await close(); } finally { rmSync(workspace, { recursive: true, force: true }); } });
  const fields = { firstName: "Synthetic", lastName: "Operator", email: "fence@ucsd.edu", password: "synthetic-fence-password", createdAt: AT };
  const active = await finishProfileOnboarding(runtime.storage.session, runtime.historical.signUp(withFixtureUcpath(fields)));
  if (active.state !== "active") throw new Error("synthetic sign-up refused");
  const context = runtime.storage.selectedContext(active.token);
  const duo = () => {
    const owner = machine.profiles.admitProfile(active.profileId);
    try { const store = createDuoCredentialStore(owner, clock); return { identity: store.identity(), ready: store.credentials().map(row => row.credentialId) }; }
    finally { owner.release(); }
  };
  const before = duo();
  const opened = runtime.storage.session.beginDuoReenrol(active.token);
  const started = await runtime.storage.session.startDuoReenrol(active.token, opened.operationId, "key");
  const attemptId: string | undefined = started.methods.key.attemptId;
  assert.ok(attemptId);
  runtime.storage.session.confirmDuoReenrol({ token: active.token, operationId: opened.operationId, method: "key", attemptId });
  assert.equal(runtime.storage.session.readDuoReenrol(active.token, opened.operationId).step, "ready");
  const lifecycle = new RunRecordService({ database: context.database, clock, ids: { uuid: randomUUID }, publishQueued: () => undefined });
  const startRun = () => context.database.withAuthorityTransaction(repositories => {
    runtime.storage.assertCurrent(active.token);
    const config = repositories.runtimeConfig.get(); assert.ok(config);
    repositories.runs.enqueue(RunRecordSchema.parse({ ...QUEUED_RUN, envelope: { ...QUEUED_RUN.envelope, runId: randomUUID(),
      configSnapshotId: config.configSnapshotId, configFingerprint: config.configFingerprint } }));
    runtime.storage.assertCurrent(active.token);
  });
  const commit = () => runtime.storage.session.commitDuoReenrol(active.token, opened.operationId);
  return { workspace, lifetime, clock, machine, runtime, active, context, duo, before, operationId: opened.operationId, lifecycle, startRun, commit, close,
    recordFile: join(machine.stateRoot, "machine", "duo-credentials", `${active.profileId}.json`) };
}
type Staged = Awaited<ReturnType<typeof stagedRuntime>>;

function assertCommittable(f: Staged) {
  assert.equal(f.runtime.storage.session.readDuoReenrol(f.active.token, f.operationId).step, "ready");
  assert.equal(f.runtime.storage.session.prepareCurrentStorage(f.active.token).state, "available");
  assert.deepEqual(f.duo(), f.before);
}

it("lets runs start while setup is open, refuses commit while one is unsettled, and commits the idle profile", async () => {
  const f = await stagedRuntime();
  let stopped = false;
  f.runtime.activity.beginSupervisorConstruction(f.active.token);
  f.runtime.activity.bindSupervisor(f.active.token, { snapshot: () => stopped ? [] : [idleWorker], stopAll: async () => { stopped = true; return []; } });
  f.startRun();
  await assert.rejects(f.commit(), { code: "PROFILE_DUO_REENROL_BUSY", busyCounts: { runs: 1, writes: 0, duo: 0, artifacts: 0, children: 0, commands: 0 } });
  assertCommittable(f);
  for (const run of f.context.database.custody.readProfileResourceCustody().runs) {
    requireLifecycleApplied(f.lifecycle.transition({ commandId: randomUUID(), runId: run.envelope.runId, expectedVersion: run.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: AT, errorSummary: "RUN_LOGOUT_CANCELLED: synthetic" } }));
  }
  assert.deepEqual(await f.commit(), { state: "active", token: f.active.token, epoch: f.active.epoch, profileId: f.active.profileId });
  assert.notEqual(f.duo().identity, f.before.identity);
  assert.equal(f.runtime.storage.selectedContext(f.active.token), f.context);
});

const idleWorker: WorkerMemberView = { member: { workflowId: "person-lookup", workerId: "person-lookup-worker-1", ordinal: 1, poolIndex: 1 },
  lifetimeId: "aaaaaaaa-0001-4000-8000-000100000000", version: 0, state: "running", directive: "run", pid: 4242,
  startedAt: AT, activity: { state: "idle" }, browsers: [], exit: undefined, held: undefined };

it("refuses commit with PROFILE_DUO_REENROL_BUSY while a worker holds a run or a command is live", async () => {
  for (const hold of ["child", "command"] as const) {
    const f = await stagedRuntime();
    let liveHold = true;
    if (hold === "child") {
      let stopped = false;
      f.runtime.activity.beginSupervisorConstruction(f.active.token);
      const claimed: WorkerMemberView = { ...idleWorker, activity: { state: "waiting", runId: RunIdSchema.parse(QUEUED_RUN.envelope.runId), waiting: "closing" } };
      f.runtime.activity.bindSupervisor(f.active.token, { snapshot: () => stopped ? [] : [liveHold ? claimed : idleWorker], stopAll: async () => { stopped = true; return []; } });
    } else {
      const command: ProfileCommandActivity = { hasUnquiescedWork: () => liveHold, requestCancellation() {}, awaitCancellation: () => Promise.resolve() };
      f.runtime.activity.registerCommandActivity(f.active.token, command);
    }
    await assert.rejects(f.commit(), { code: "PROFILE_DUO_REENROL_BUSY" }, hold);
    assertCommittable(f);
    liveHold = false;
    await f.commit();
    assert.notEqual(f.duo().identity, f.before.identity);
  }
});

it("refuses commit with PROFILE_DUO_REENROL_BUSY for an open write intent, a held Duo lease and a pending artifact", async () => {
  for (const facts of [{ writeIntents: [{ status: "attempting" }] }, { duoLeases: [{ state: "held" }] }, { pendingArtifacts: [{}] }]) {
    const f = await stagedRuntime();
    const read = f.context.database.custody.readProfileResourceCustody.bind(f.context.database);
    const spy = vi.spyOn(f.context.database.custody, "readProfileResourceCustody").mockImplementation(() => ({ ...read(), ...facts }) as ReturnType<typeof read>);
    await assert.rejects(f.commit(), { code: "PROFILE_DUO_REENROL_BUSY" }, Object.keys(facts)[0]);
    spy.mockRestore();
    assertCommittable(f);
  }
});

it("refuses commit with the retryable PROFILE_DUO_REENROL_BUSY while another writer holds the lock at either idle check, then commits", async () => {
  for (const check of [1, 2]) {
    const f = await stagedRuntime();
    const transaction = f.context.database.withAuthorityTransaction.bind(f.context.database);
    let calls = 0;
    const spy = vi.spyOn(f.context.database, "withAuthorityTransaction").mockImplementation((...args: Parameters<typeof transaction>) => {
      if (++calls === check) throw new AuthorityWriterBusyError({ cause: new Error("database is locked") });
      return transaction(...args);
    });
    await assert.rejects(f.commit(), { code: "PROFILE_DUO_REENROL_BUSY", busyCounts: undefined }, `check ${String(check)}`);
    assertCommittable(f);
    assert.equal(f.runtime.storage.session.duoReenrolCommitHeld(f.active.profileId), false);
    assert.deepEqual(await f.commit(), { state: "active", token: f.active.token, epoch: f.active.epoch, profileId: f.active.profileId });
    spy.mockRestore();
    assert.notEqual(f.duo().identity, f.before.identity);
  }
});

it("holds the profile closed after an unsettled commit effect: the selected context, guarded transactions and run starts refuse", async () => {
  const f = await stagedRuntime();
  const rename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((source, destination) => {
    if (String(destination) === f.recordFile) throw new Error("synthetic record publication failure");
    return rename(source, destination);
  });
  syncBuiltinESMExports();
  await assert.rejects(f.commit(), { code: "PROFILE_DUO_REENROL_UNCERTAIN" });
  vi.restoreAllMocks(); syncBuiltinESMExports();
  assert.equal(f.runtime.storage.session.duoReenrolCommitHeld(f.active.profileId), true);
  assert.throws(() => f.runtime.storage.selectedContext(f.active.token), { code: "PROFILE_SESSION_STALE" });
  assert.throws(() => f.runtime.storage.assertCurrent(f.active.token), { code: "PROFILE_SESSION_STALE" });
  const runs = f.context.database.custody.readProfileResourceCustody().runs.length;
  assert.throws(() => f.startRun(), { code: "PROFILE_SESSION_STALE" });
  assert.equal(f.context.database.custody.readProfileResourceCustody().runs.length, runs);
  assert.equal((await f.runtime.storage.session.readCurrentAuthority(f.active.token)).state, "refused");
  await assert.rejects(f.close(), { code: "RUNTIME_CUSTODY_UNCERTAIN" });
});

it("boot rolls a recorded commit forward under stopped custody before any session", async () => {
  const f = await stagedRuntime();
  let left = 2;
  const rename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((source, destination) => {
    if (left > 0 && String(destination) === f.recordFile) { left--; throw new Error("synthetic record publication failure"); }
    return rename(source, destination);
  });
  syncBuiltinESMExports();
  await assert.rejects(f.commit(), { code: "PROFILE_DUO_REENROL_UNCERTAIN" });
  vi.restoreAllMocks(); syncBuiltinESMExports();
  assert.equal(f.runtime.storage.session.duoReenrolCommitHeld(f.active.profileId), true);
  await assert.rejects(f.close(), { code: "RUNTIME_CUSTODY_UNCERTAIN" });

  await initializeRegisteredPersonStores(f.workspace, f.lifetime, { primaryDisplay: null }, f.clock);
  const machine = acquireEntrypointAdmission(f.workspace, "exclusive", f.lifetime);
  const runtime = composeProfileRuntime({ onboardingDuo: syntheticOnboardingDuo(), admission: machine, clock: f.clock, hostFacts: { primaryDisplay: null } });
  try {
    assert.deepEqual(machine.profiles.readDuoReenrolCommitProfileIds(), []);
    const resumed = runtime.storage.session.openInstallationPerson({ at: AT });
    assert.equal(resumed.state, "active");
    if (resumed.state === "active") assert.equal(runtime.storage.session.prepareCurrentStorage(resumed.token).state, "available");
    const owner = machine.profiles.admitProfile(f.active.profileId);
    try { assert.notEqual(createDuoCredentialStore(owner, f.clock).identity(), f.before.identity); } finally { owner.release(); }
  } finally { await runtime.logout.close("shutdown"); machine.release(); }
});

it("boot holds only that person when the recorded commit cannot be proved", async () => {
  const f = await stagedRuntime();
  const rename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((source, destination) => {
    if (String(destination) === f.recordFile) throw new Error("synthetic record publication failure");
    return rename(source, destination);
  });
  syncBuiltinESMExports();
  await assert.rejects(f.commit(), { code: "PROFILE_DUO_REENROL_UNCERTAIN" });
  vi.restoreAllMocks(); syncBuiltinESMExports();
  await assert.rejects(f.close(), { code: "RUNTIME_CUSTODY_UNCERTAIN" });
  fs.writeFileSync(f.recordFile, "{}", { mode: 0o600 });

  await initializeRegisteredPersonStores(f.workspace, f.lifetime, { primaryDisplay: null }, f.clock);
  const machine = acquireEntrypointAdmission(f.workspace, "exclusive", f.lifetime);
  const runtime = composeProfileRuntime({ onboardingDuo: syntheticOnboardingDuo(), admission: machine, clock: f.clock, hostFacts: { primaryDisplay: null } });
  try {
    assert.deepEqual(machine.profiles.readDuoReenrolCommitProfileIds(), [f.active.profileId]);
    assert.equal(machine.readProfileRegistry().activeProfileId, null);
    assert.throws(() => runtime.storage.session.openInstallationPerson({ at: AT }), { code: "PROFILE_DUO_REENROL_UNCERTAIN" });
  } finally { await runtime.logout.close("shutdown"); machine.release(); }
});

async function leftoverDraft(stage: "pending" | "proved", quit: "clean" | "crash") {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "duo-reenrol-boot-")));
  cleanups.push(async () => { rmSync(workspace, { recursive: true, force: true }); });
  const lifetime = await runtimeLifetimeLock();
  const clock = manualClock(new Date(AT));
  const machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  mkdirSync(join(workspace, rebuildRuntimeIsolation.processLockRoot), { recursive: true, mode: 0o700 });
  const runtime = composeHistoricalRuntime({ onboardingDuo: syntheticOnboardingDuo(), admission: machine, clock, hostFacts: { primaryDisplay: null } });
  const fields = { firstName: "Synthetic", lastName: "Operator", email: "boot@ucsd.edu", password: "synthetic-boot-password", createdAt: AT };
  const active = await finishProfileOnboarding(runtime.storage.session, runtime.historical.signUp(withFixtureUcpath(fields)));
  if (active.state !== "active") throw new Error("synthetic sign-up refused");
  const duo = (admission: typeof machine) => {
    const owner = admission.profiles.admitProfile(active.profileId);
    try { const store = createDuoCredentialStore(owner, clock); return { identity: store.identity(), rows: store.read().credentials }; }
    finally { owner.release(); }
  };
  const before = duo(machine);
  const opened = runtime.storage.session.beginDuoReenrol(active.token);
  const started = await runtime.storage.session.startDuoReenrol(active.token, opened.operationId, "key");
  const attemptId: string | undefined = started.methods.key.attemptId;
  assert.ok(attemptId);
  if (stage === "proved") runtime.storage.session.confirmDuoReenrol({ token: active.token, operationId: opened.operationId, method: "key", attemptId });
  if (quit === "clean") await runtime.logout.close("shutdown");
  const stateRoot = machine.stateRoot;
  machine.release();
  const operationFile = join(stateRoot, "machine", "operations", `${opened.operationId}.json`);
  return { workspace, lifetime, clock, fields, active, before, duo, operationId: opened.operationId, operationFile,
    operation: () => fs.existsSync(operationFile) ? DuoReenrolOperationSchema.parse(JSON.parse(fs.readFileSync(operationFile, "utf8"))) : undefined,
    protectedFile: join(stateRoot, "profiles", active.profileId, "credentials", "protected.json"),
    headFile: join(stateRoot, "machine", "credential-keys", `${active.profileId}.json`),
    recordFile: join(stateRoot, "machine", "duo-credentials", `${active.profileId}.json`) };
}
type Leftover = Awaited<ReturnType<typeof leftoverDraft>>;

async function startUnrecovered(f: Leftover) {
  await initializeRegisteredPersonStores(f.workspace, f.lifetime, { primaryDisplay: null }, f.clock);
  const machine = acquireEntrypointAdmission(f.workspace, "exclusive", f.lifetime);
  const runtime = composeProfileRuntime({ onboardingDuo: syntheticOnboardingDuo(), admission: machine, clock: f.clock, hostFacts: { primaryDisplay: null } });
  const selected = machine.readProfileRegistry().activeProfileId;
  let closed = false;
  const close = async () => { if (closed) return; closed = true; try { await runtime.logout.close("shutdown"); } finally { machine.release(); } };
  cleanups.push(close);
  return { machine, runtime, selected, close };
}

async function boot(f: Leftover) {
  const started = await startUnrecovered(f);
  await started.runtime.storage.session.recoverOnboarding();
  return started;
}

function damagedProtectedRecords(f: Leftover) {
  const machine = acquireEntrypointAdmission(f.workspace, "exclusive", f.lifetime), owner = machine.profiles.admitProfile(f.active.profileId);
  registerBoundProfile(owner, machine);
  const valid = fs.readFileSync(f.protectedFile);
  const reframed = (change: Readonly<Record<string, string>>) =>
    Buffer.from(canonicalJsonStringify({ ...z.looseObject({}).parse(JSON.parse(valid.toString("utf8"))), ...change }));
  const resealed = (change: (document: Record<string, unknown>) => unknown) => {
    try {
      rewriteAuthenticatedCredentialFixture(machine.stateRoot, f.active.profileId, value => change(z.looseObject({}).parse(value)));
      return fs.readFileSync(f.protectedFile);
    } finally { fs.writeFileSync(f.protectedFile, valid, { mode: 0o600 }); }
  };
  try {
    const Revisioned = z.looseObject({ revision: z.number() });
    return { valid, damages: [
      { name: "missing", code: "DUO_CREDENTIAL_UNAVAILABLE" },
      { name: "malformed", code: "DUO_CREDENTIAL_UNAVAILABLE", bytes: Buffer.from("{}") },
      { name: "truncated", code: "DUO_CREDENTIAL_UNAVAILABLE", bytes: valid.subarray(0, valid.length - 40) },
      { name: "another owner", code: "DUO_CREDENTIAL_UNAVAILABLE", bytes: reframed({ profileId: randomUUID() }) },
      { name: "another key", code: "DUO_CREDENTIAL_UNAVAILABLE", bytes: reframed({ keyId: randomUUID() }) },
      { name: "unauthenticated", code: "DUO_CREDENTIAL_UNAVAILABLE", bytes: reframed({ tag: randomBytes(16).toString("base64") }) },
      { name: "another revision", code: "DUO_CREDENTIAL_UNAVAILABLE", bytes: resealed(document => {
        const record = Revisioned.parse(document.record);
        return { ...document, record: { ...record, revision: record.revision + 1 } };
      }) },
      { name: "older schema", code: "CREDENTIAL_CONVERSION_REQUIRED", bytes: resealed(document => ({ ...document, schemaVersion: 4 })) },
    ] satisfies readonly Readonly<{ name: string; code: string; bytes?: Buffer }>[] };
  } finally {
    unregisterBoundProfile(owner);
    owner.release();
    machine.release();
  }
}

function deselect(f: Leftover) {
  const machine = acquireEntrypointAdmission(f.workspace, "exclusive", f.lifetime);
  try { createProfileRegistry(machine).advanceSession(null, "profile-startup-held"); } finally { machine.release(); }
}

function retainedDiscardStage(f: Leftover) {
  const operation = f.operation();
  assert.ok(operation?.abort !== undefined);
  const stage = join(dirname(f.recordFile), `.${f.active.profileId}.${operation.draft.accountId}.reenrol-duo.canonical.tmp`);
  assert.equal(fs.existsSync(stage), true);
  return stage;
}

for (const [stage, quit] of [["pending", "clean"], ["proved", "clean"], ["proved", "crash"]] as const) {
  it(`boot keeps the person selected and discards a re-enrolment left ${stage === "pending" ? "with a pending attempt" : "with both methods proved"} at a ${quit === "clean" ? "quit" : "crash"}`, async () => {
    const f = await leftoverDraft(stage, quit);
    const booted = await boot(f);
    assert.equal(booted.selected, f.active.profileId);
    assert.equal(f.operation(), undefined);
    const resumed = booted.runtime.storage.session.openInstallationPerson({ at: AT });
    assert.equal(resumed.state, "active");
    if (resumed.state === "active") assert.equal(booted.runtime.storage.session.prepareCurrentStorage(resumed.token).state, "available");
    assert.deepEqual(f.duo(booted.machine), f.before);
  });
}

it("boot aborts a deselected person's leftover re-enrolment without holding them, and their next sign-in discards it", async () => {
  const f = await leftoverDraft("pending", "clean");
  deselect(f);
  for (let index = 0; index < 2; index++) {
    const booted = await boot(f);
    const operation = f.operation();
    assert.ok(operation?.abort !== undefined);
    assert.equal(operation.draft.attempts.every(attempt => attempt.providerClosedAt !== undefined), true);
    if (index === 0) { await booted.close(); continue; }
    const signedIn = booted.runtime.storage.session.openInstallationPerson({ at: AT });
    assert.ok(signedIn.state === "active");
    assert.equal(f.operation(), undefined);
    assert.deepEqual(f.duo(booted.machine), f.before);
    assert.throws(() => booted.runtime.storage.session.readDuoReenrol(signedIn.token, f.operationId), { code: "PROFILE_SESSION_STALE" });
    const fresh = booted.runtime.storage.session.beginDuoReenrol(signedIn.token);
    assert.deepEqual([fresh.operationId !== f.operationId, fresh.methods.key.state], [true, "idle"]);
  }
});

it("a sign-in whose leftover discard fails stays signed out with the draft aborted, and the next sign-in finishes it", async () => {
  const f = await leftoverDraft("proved", "clean");
  const { valid: protectedBytes, damages } = damagedProtectedRecords(f);
  deselect(f);
  const booted = await boot(f);
  const rename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((source, destination) => {
    if (String(destination) === f.recordFile) throw new Error("synthetic record publication failure");
    return rename(source, destination);
  });
  syncBuiltinESMExports();
  assert.throws(() => booted.runtime.storage.session.openInstallationPerson({ at: AT }), { code: "DUO_CREDENTIAL_UNCERTAIN" });
  vi.restoreAllMocks(); syncBuiltinESMExports();
  assert.equal(booted.machine.readProfileRegistry().activeProfileId, null);
  const stage = retainedDiscardStage(f);
  const foreign = join(dirname(stage), `.${f.active.profileId}.${randomUUID()}.reenrol-duo.canonical.tmp`);
  const retained = fs.readFileSync(stage);
  fs.copyFileSync(stage, foreign);
  assert.throws(() => booted.runtime.storage.session.openInstallationPerson({ at: AT }), { code: "DUO_CREDENTIAL_UNAVAILABLE" });
  assert.equal(booted.machine.readProfileRegistry().activeProfileId, null);
  assert.ok(f.operation()?.abort !== undefined);
  assert.equal(fs.readFileSync(stage).equals(retained), true);
  assert.equal(fs.readFileSync(foreign).equals(retained), true);
  fs.unlinkSync(foreign);

  assert.deepEqual(fs.readFileSync(f.protectedFile), protectedBytes);
  const evidence = [f.operationFile, f.recordFile, f.headFile, stage], previous = evidence.map(path => fs.readFileSync(path));
  for (const { name, code, bytes } of damages) {
    if (bytes === undefined) fs.unlinkSync(f.protectedFile);
    else fs.writeFileSync(f.protectedFile, bytes, { mode: 0o600 });
    assert.throws(() => booted.runtime.storage.session.openInstallationPerson({ at: AT }), { code }, name);
    assert.equal(booted.machine.readProfileRegistry().activeProfileId, null, name);
    assert.equal(booted.runtime.storage.session.prepareCurrentStorage(f.active.token).state, "refused", name);
    assert.deepEqual(evidence.map(path => fs.readFileSync(path)), previous, name);
    assert.deepEqual(fs.existsSync(f.protectedFile) ? fs.readFileSync(f.protectedFile) : undefined, bytes, name);
    fs.writeFileSync(f.protectedFile, protectedBytes, { mode: 0o600 });
  }

  const resumed = booted.runtime.storage.session.openInstallationPerson({ at: AT });
  assert.ok(resumed.state === "active" && resumed.profileId === f.active.profileId);
  assert.equal(booted.runtime.storage.session.prepareCurrentStorage(resumed.token).state, "available");
  assert.deepEqual(fs.readFileSync(f.protectedFile), protectedBytes);
  assert.equal(fs.existsSync(stage), false);
  assert.equal(f.operation(), undefined);
  assert.deepEqual(f.duo(booted.machine), f.before);
});

it("boot keeps the selected person's draft when the protected record is lost before the discard, and the next recovery finishes it", async () => {
  const f = await leftoverDraft("proved", "clean");
  const started = await startUnrecovered(f);
  assert.equal(started.selected, f.active.profileId);
  const protectedBytes = fs.readFileSync(f.protectedFile), evidence = [f.recordFile, f.headFile], previous = evidence.map(path => fs.readFileSync(path));
  fs.unlinkSync(f.protectedFile);
  await assert.rejects(started.runtime.storage.session.recoverOnboarding(), { code: "DUO_CREDENTIAL_UNAVAILABLE" });
  assert.ok(f.operation()?.abort !== undefined);
  assert.deepEqual(evidence.map(path => fs.readFileSync(path)), previous);
  fs.writeFileSync(f.protectedFile, protectedBytes, { mode: 0o600 });
  await started.runtime.storage.session.recoverOnboarding();
  assert.equal(f.operation(), undefined);
  assert.equal(started.runtime.storage.session.openInstallationPerson({ at: AT }).state, "active");
  assert.deepEqual(f.duo(started.machine), f.before);
});

it("a sign-in resumes a leftover discard stopped after its head publish on a record that still holds a ready platform row", async () => {
  const f = await leftoverDraft("proved", "clean");
  const machine = acquireEntrypointAdmission(f.workspace, "exclusive", f.lifetime), owner = machine.profiles.admitProfile(f.active.profileId);
  registerBoundProfile(owner, machine);
  const platformId = randomBytes(32).toString("base64url");
  try {
    const Rows = z.looseObject({ credentials: z.array(z.looseObject({ state: z.string(), authenticator: z.looseObject({}).optional() })) });
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    rewriteAuthenticatedCredentialFixture(machine.stateRoot, f.active.profileId, value => {
      const rows = Rows.parse(value).credentials, ready = rows.find(row => row.state === "ready"); assert.ok(ready);
      return { credentials: [...rows, { ...ready, credentialId: platformId,
        privateKeyPkcs8: pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
        publicKeySpki: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
        authenticator: { ...ready.authenticator, transport: "internal" } }] };
    }, "duo");
    assert.match(JSON.stringify(readAuthenticatedCredentialFixture(machine.stateRoot, f.active.profileId, "duo")), /"internal"/u);
  } finally {
    unregisterBoundProfile(owner);
    owner.release();
    machine.release();
  }
  deselect(f);
  const booted = await boot(f);
  const rename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((source, destination) => {
    if (String(destination) === f.recordFile) throw new Error("synthetic stop after the head publish");
    return rename(source, destination);
  });
  syncBuiltinESMExports();
  assert.throws(() => booted.runtime.storage.session.openInstallationPerson({ at: AT }), { code: "DUO_CREDENTIAL_UNCERTAIN" });
  vi.restoreAllMocks(); syncBuiltinESMExports();
  const head = z.looseObject({ retired: z.array(z.string()) }).parse(JSON.parse(fs.readFileSync(join(dirname(dirname(f.recordFile)), "credential-keys", `${f.active.profileId}.json`), "utf8")));
  assert.ok(head.retired.includes(platformId));
  assert.equal(booted.machine.readProfileRegistry().activeProfileId, null);
  const stage = retainedDiscardStage(f);

  assert.equal(booted.runtime.storage.session.openInstallationPerson({ at: AT }).state, "active");
  assert.equal(fs.existsSync(stage), false);
  assert.equal(f.operation(), undefined);
  assert.deepEqual(f.duo(booted.machine), f.before);
});
