import { ProfileVerifierDocumentSchema, StoppedRegistryV5Schema } from "../../../../src/backend/storage/stopped-login-formats.js";
import { stoppedLoginStore } from "../../../support/fixtures/storage/stopped-login.js";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { composeHistoricalRuntime } from "../../../support/helpers/backend/historical-runtime.js";
import { composeDashboardApplication } from "../../../support/helpers/backend/public-profile-shell.js";
import { readyPublicSignUp } from "../../../support/helpers/backend/public-profile-shell.js";
import { BOUND_FIXTURE_SIGN_IN } from "../../../support/helpers/fixture-onboarding.js";
import { profileProcessQuery } from "../../../../src/backend/storage/maintenance/process-closure.js";
import { fixturePerson } from "../../../support/helpers/backend/historical-profile.js";
import { DatabaseSync } from "node:sqlite";
import { WRITE_INTENT_ATTEMPTING } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { healthyRuntimePreflightRunners } from "../../../support/fixtures/preflight-seams.js";
import { PublicProfileStateSchema } from "../../../../src/models/profiles/public-profile.js";
import { TimelineAppendSchema } from "../../../../src/models/events/timeline.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import nativeFs, { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, onTestFinished, vi } from "vitest";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { AccountDeletionIntentSchema, AccountDeletionIntentUnresolvedError } from "../../../../src/backend/storage/maintenance/interrupted-account-deletion.js";
import { AccountDeletionSchema } from "../../../../src/backend/storage/maintenance/account-deletion.js";
import { fixedLayoutEntries } from "../../../../src/backend/storage/maintenance/fixed-layout.js";
import { fileStatus } from "../../../../src/backend/storage/file-identity.js";
import { privatePathRejects } from "../../../../src/backend/storage/private-path.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { syntheticOnboardingDuo } from "../../../support/helpers/admission-fixture.js";
import { FakeKeyringEntry } from "../../../support/helpers/credential-keychain-fake.js";
import { sharedProfileCookieTabs } from "../../../support/helpers/dashboard/shared-profile-cookie-tabs.js";
import * as notificationHealthOwner from "../../../../src/backend/app/composition/dashboard/notification-health.js";
import { readNotificationHealth } from "../../../../src/backend/app/composition/dashboard/notification-health.js";
import { notificationFirstPasses } from "../../../support/helpers/dashboard/notification-first-passes.js";

vi.mock("../../../../src/backend/app/composition/dashboard/notification-health.js", async importOriginal => {
  const actual = await importOriginal<typeof notificationHealthOwner>();
  return { ...actual, readNotificationHealth: vi.fn(actual.readNotificationHealth) };
});

async function installation(email: string = BOUND_FIXTURE_SIGN_IN.email) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "account-deletion-")));
  let lifetime = await RuntimeLifetimeLock.acquire(0), machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  mkdirSync(join(workspace, rebuildRuntimeIsolation.processLockRoot), { recursive: true, mode: 0o700 });
  const runtime = composeHistoricalRuntime({ admission: machine, clock: systemClock, hostFacts: { primaryDisplay: null }, onboardingDuo: syntheticOnboardingDuo() });
  async function signUp() {
    const active = await fixturePerson(machine, runtime.historical, { firstName: "Fixture", lastName: "Operator", email,
      password: "disposable-fixture-password", createdAt: systemClock.now().toISOString() });
    if (active.state !== "active") throw new Error("actual signup required"); return active;
  }
  async function logOut(active: Awaited<ReturnType<typeof signUp>>) {
    await runtime.logout.drainForLogout(active.token);
    const pending = runtime.storage.settlement.beginErasure(active.token, { at: systemClock.now().toISOString() });
    if (pending.state !== "cancelling" || pending.operationId === undefined) throw new Error("actual logout required");
    await runtime.logout.awaitClosurePreparation(active.profileId);
    assert.equal(runtime.storage.settlement.resumeLogout(pending.operationId).state, "signed-out");
    return pending.operationId;
  }
  async function retainBackup(active: Awaited<ReturnType<typeof signUp>>) {
    const context = runtime.storage.selectedContext(active.token), directory = join(machine.stateRoot, "profiles", active.profileId, "backups", "authority");
    const backup = await new AuthorityBackupService(context.admission, context.database.backup, { directory }, systemClock)
      .request({ trigger: "schema-migration", requiredGeneration: context.database.getMeta().authorityGeneration });
    assert.equal(backup.state, "verified");
    const manifest = backup.manifests.at(-1); assert.ok(manifest);
    return join(directory, manifest.backupFileName);
  }
  return { workspace, runtime, signUp, retainBackup, logOut,
    get machine() { return machine; }, get lifetime() { return lifetime; },
    shareDashboard() {
      machine.release();
      machine = acquireEntrypointAdmission(workspace, "shared", lifetime);
    },
    async restart(prepareStopped?: () => void) {
      await runtime.logout.close(); machine.release(); await lifetime.close();
      lifetime = await RuntimeLifetimeLock.acquire(0);
      if (prepareStopped) {
        prepareStopped();
        RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(workspace, lifetime).release();
      }
      machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
    },
    async close() { await runtime.logout.close(); machine.release(); await lifetime.close(); rmSync(workspace, { recursive: true, force: true }); } };
}

async function populated(email: string) {
  const setup = await installation(email);
  const active = await setup.signUp();
  const root = join(setup.machine.stateRoot, "profiles", active.profileId);
  const retained = await setup.retainBackup(active), operationId = await setup.logOut(active);
  return Object.assign(setup, { active, root, operationId, retained });
}

async function fixture() {
  const peer = await populated("other@ucsd.edu");
  onTestFinished(() => peer.close());
  const current = await populated("fixture@ucsd.edu");
  return Object.assign(current, { peer, otherRoot: peer.root, otherRetained: peer.retained });
}

function syntheticProcessCensus() {
  const query = vi.spyOn(profileProcessQuery, "spawnSync").mockImplementation(command => ({ pid: 0, output: [], stderr: "", status: 0, signal: null,
    stdout: command === "/bin/ps" ? " 1 synthetic-proof\n" : "p1\nfcwd\ntDIR\nn/synthetic-other-root\n" }));
  onTestFinished(() => { query.mockRestore(); });
}

function profilePost(base: string) {
  return (path: string, body: unknown, credential?: string, origin = base) => fetch(`${base}/api/v1/profile/${path}`, {
    method: "POST", headers: { origin, "content-type": "application/json", ...(credential === undefined ? {} : { "x-relay-session": credential }) }, body: JSON.stringify(body),
  });
}

it.each(["workspace", "historical"] as const)("requires current confirmation to erase a %s profile through the dashboard and set up again", async kind => {
  const f = await installation();
  onTestFinished(() => f.close());
  syntheticProcessCensus();
  await f.runtime.logout.close();
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(f.workspace, name));
  const app = await composeDashboardApplication({ lifetimeLock: f.lifetime, admission: f.machine, isolation: rebuildRuntimeIsolation,
    repoRoot: f.workspace, backendPortOverride: 0, frontendPortOverride: 0, onboardingDuo: syntheticOnboardingDuo(),
    env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners });
  onTestFinished(() => app.stop());
  const base = `http://127.0.0.1:${app.port}`;
  const response = kind === "workspace" ? await fetch(base + "/api/v1/profile/state")
    : await (await readyPublicSignUp(base, "confirmed", null)).finish();
  const active = PublicProfileStateSchema.parse(await response.json());
  assert.ok(active.state === "active");
  const credential = response.headers.get("x-relay-session");
  assert.ok(credential);
  const confirmation = { confirmed: true, expectedProfileId: active.profileId, expectedEpoch: active.epoch };
  if (kind === "workspace") {
    assert.equal(active.duoState, "not-set-up");
    assert.equal(f.machine.readProfileRegistry().profiles[0]?.registration.workspace, true);
  }
  const post = profilePost(base), path = "delete-account";
  assert.equal((await post(path, confirmation)).status, 409);
  assert.equal((await post(path, { ...confirmation, expectedEpoch: active.epoch + 1 }, credential)).status, 409);
  assert.equal((await post(path, { ...confirmation, confirmed: false }, credential)).status, 400);
  const erased = await post(path, confirmation, credential);
  assert.equal(erased.status, 200);
  assert.deepEqual(await erased.json(), { state: "signed-out", signUpRequired: true });
  const next = PublicProfileStateSchema.parse(await (await fetch(base + "/api/v1/profile/state")).json());
  assert.ok(next.state === "active" && next.duoState === "not-set-up");
  assert.notEqual(next.profileId, active.profileId);
});

async function loginFreeInstallation() {
  const f = await installation();
  onTestFinished(() => f.close());
  syntheticProcessCensus();
  const setup = () => f.runtime.storage.session.openInstallationPerson({ createWorkspace: true, at: systemClock.now().toISOString() });
  const active = setup();
  assert.equal(active.state, "active");
  assert.equal(f.machine.readProfileRegistry().profiles[0]?.registration.workspace, true);
  const backup = await f.retainBackup(active);
  const operation = await f.logOut(active);
  const journal = join(f.workspace, ".tracker", "control", "account-deletion.json");
  const root = join(f.machine.stateRoot, "profiles", active.profileId);
  const key = `Relay:${f.machine.locator.installationId}:${active.profileId}`;
  const hasKey = () => FakeKeyringEntry.snapshot().some(([account]) => account === key);
  assert.equal(hasKey(), true);
  return { f, setup, active, operation, backup, journal, root, hasKey };
}

it("erases a login-free workspace and opens a fresh workspace", async () => {
  const { f, setup, active, operation, backup, journal, root, hasKey } = await loginFreeInstallation();
  assert.throws(() => f.runtime.storage.settlement.deleteLoggedOutAccount("foreign"), { code: "PROFILE_SESSION_STALE" });
  assert.equal(existsSync(journal), false);
  assert.equal(existsSync(backup), true);
  f.runtime.storage.settlement.deleteLoggedOutAccount(operation);
  assert.equal(hasKey(), false);
  assert.equal(existsSync(root), false);
  assert.equal(existsSync(journal), false);
  assert.equal(existsSync(backup), false);
  assert.deepEqual(f.machine.readProfileRegistry().profiles, []);
  const next = setup();
  assert.equal(next.state, "active");
  assert.notEqual(next.profileId, active.profileId);
});

it("resumes login-free erasure after interruption with a verified backup", async () => {
  const { f, operation, backup, journal, root, hasKey } = await loginFreeInstallation();
  const unlink = nativeFs.unlinkSync;
  const stop = vi.spyOn(nativeFs, "unlinkSync").mockImplementation(path => {
    if (String(path) === backup) throw new Error("synthetic erasure interruption");
    unlink(path);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => f.runtime.storage.settlement.deleteLoggedOutAccount(operation), { code: "PROFILE_ACCOUNT_DELETION_REFUSED" }); }
  finally {
    stop.mockRestore();
    syncBuiltinESMExports();
  }
  assert.equal(hasKey(), false);
  assert.equal(existsSync(backup), true);
  const plan = AccountDeletionSchema.parse(JSON.parse(readFileSync(journal, "utf8")));
  assert.equal(plan.pending, true);
  assert.equal("priorVerifiers" in plan, false);
  assert.equal("verifiers" in plan, false);
  await f.restart();
  assert.equal(existsSync(journal), false);
  assert.equal(existsSync(root), false);
  assert.deepEqual(f.machine.readProfileRegistry().profiles, []);
});

function interruptDirectorySync(directory: string, when: () => boolean, failure: Error) {
  const expected = nativeFs.statSync(directory);
  const sync = nativeFs.fsyncSync;
  let interrupted = false;
  const spy = vi.spyOn(nativeFs, "fsyncSync").mockImplementation(fd => {
    const opened = nativeFs.fstatSync(fd);
    if (!interrupted && opened.dev === expected.dev && opened.ino === expected.ino && when()) {
      interrupted = true;
      throw failure;
    }
    sync(fd);
  });
  syncBuiltinESMExports();
  return () => {
    spy.mockRestore();
    syncBuiltinESMExports();
  };
}

it.each(["root", "head", "registry"] as const)("syncs the already applied %s erase step before advancing recovery", async boundary => {
  const { f, active, operation, journal, root, hasKey } = await loginFreeInstallation();
  const machine = join(f.machine.stateRoot, "machine");
  const entry = { root, head: join(machine, "credential-keys", `${active.profileId}.json`), registry: join(machine, "profiles.json") }[boundary];
  const before = boundary === "registry" ? readFileSync(entry) : undefined;
  const effectVisible = () => before === undefined ? !existsSync(entry) : !readFileSync(entry).equals(before);
  const failure = new Error("synthetic directory sync interruption");
  const restore = interruptDirectorySync(dirname(entry), effectVisible, failure);
  try {
    assert.throws(() => f.runtime.storage.settlement.deleteLoggedOutAccount(operation),
      error => error instanceof Error && error.cause instanceof Error && error.cause.cause === failure);
  } finally { restore(); }
  assert.equal(effectVisible(), true);
  assert.equal(hasKey(), false);
  const captured = readFileSync(journal);
  const witnessPath = join(dirname(journal), "profile-registry.json");
  const witness = readFileSync(witnessPath);
  const plan = AccountDeletionSchema.parse(JSON.parse(captured.toString("utf8")));
  assert.equal(plan.pending, boundary !== "registry");
  assert.equal(plan.credentialCursor, { root: 0, head: 1, registry: 2 }[boundary]);
  const restoreReplay = interruptDirectorySync(dirname(entry), effectVisible, failure);
  try {
    await assert.rejects(f.restart(), error => error instanceof Error && error.cause === failure);
  } finally { restoreReplay(); }
  assert.deepEqual(readFileSync(journal), captured);
  assert.deepEqual(readFileSync(witnessPath), witness);
  await f.restart();
  assert.equal(existsSync(journal), false);
  assert.equal(existsSync(root), false);
  assert.deepEqual(f.machine.readProfileRegistry().profiles, []);
});

it.each(["operation", "head-value"] as const)("refuses changed %s evidence before current-format recovery removes the key", async change => {
  const { f, active, operation, journal, root, backup, hasKey } = await loginFreeInstallation();
  const machine = join(f.machine.stateRoot, "machine");
  const head = join(machine, "credential-keys", `${active.profileId}.json`);
  const pending = join(machine, "credential-operations", `${active.profileId}.json`);
  const failure = new Error("synthetic journal publication interruption");
  const restore = interruptDirectorySync(dirname(journal), () => existsSync(journal), failure);
  try {
    assert.throws(() => f.runtime.storage.settlement.deleteLoggedOutAccount(operation), error => error instanceof Error && error.cause === failure);
  } finally { restore(); }
  assert.equal(hasKey(), true);
  const plan = AccountDeletionSchema.parse(JSON.parse(readFileSync(journal, "utf8")));
  assert.deepEqual([plan.cursor, plan.credentialCursor, plan.pending], [0, 0, false]);
  if (change === "operation") {
    mkdirSync(dirname(pending), { recursive: true, mode: 0o700 });
    writeFileSync(pending, "{}", { mode: 0o600, flag: "wx" });
  } else {
    const changed = AccountDeletionSchema.parse({ ...plan, head: { ...plan.head, key: { ...plan.head.key, keyId: plan.operationId } } });
    assert.notEqual(changed.head.key.keyId, plan.head.key.keyId);
    writeFileSync(journal, JSON.stringify(changed));
  }
  const captured = readFileSync(journal);
  const profile = fixedLayoutEntries(root);
  const headBytes = readFileSync(head);
  const registry = readFileSync(join(machine, "profiles.json"));
  await assert.rejects(f.restart(),
    error => error instanceof Error && error.cause instanceof Error && error.cause.message === "account-deletion-credentials-changed");
  assert.equal(hasKey(), true);
  assert.equal(existsSync(backup), true);
  assert.deepEqual(fixedLayoutEntries(root), profile);
  assert.deepEqual(readFileSync(head), headBytes);
  assert.deepEqual(readFileSync(join(machine, "profiles.json")), registry);
  assert.deepEqual(readFileSync(journal), captured);
  if (change === "operation") assert.equal(readFileSync(pending, "utf8"), "{}");
});

it("deletes only the confirmed logged-out account, including native key and local backups", async () => {
  const f = await fixture();
  try {
    const other = fixedLayoutEntries(f.otherRoot), key = `Relay:${f.machine.locator.installationId}:${f.active.profileId}`;
    assert.ok(FakeKeyringEntry.snapshot().some(([account]) => account === key));
    assert.throws(() => f.runtime.storage.settlement.deleteLoggedOutAccount("foreign"));
    f.runtime.storage.settlement.deleteLoggedOutAccount(f.operationId);
    assert.equal(existsSync(f.root), false); assert.equal(existsSync(f.retained), false);
    for (const directory of ["credential-keys", "duo-credentials"]) assert.equal(existsSync(join(f.machine.stateRoot, "machine", directory, `${f.active.profileId}.json`)), false);
    assert.equal(FakeKeyringEntry.snapshot().some(([account]) => account === key), false);
    assert.deepEqual(fixedLayoutEntries(f.otherRoot), other);
    assert.deepEqual(f.machine.readProfileRegistry().profiles.map(row => row.profileId), []);
    assert.equal(f.runtime.storage.session.openInstallationPerson({ at: systemClock.now().toISOString() }).state, "refused");
    await f.restart();
    assert.deepEqual(f.machine.readProfileRegistry().profiles.map(row => row.profileId), []);
  } finally { await f.close(); }
});

for (const change of ["none", "unknown-member"] as const) it(`resumes interrupted erasure at startup with ${change}`, async () => {
  const f = await fixture(), original = nativeFs.unlinkSync;
  let stopped = false;
  const spy = vi.spyOn(nativeFs, "unlinkSync").mockImplementation(path => {
    if (!stopped && String(path) === f.retained) { stopped = true; throw new Error("synthetic erasure interruption"); }
    return original(path);
  }); syncBuiltinESMExports();
  try {
    assert.throws(() => f.runtime.storage.settlement.deleteLoggedOutAccount(f.operationId));
    assert.equal(stopped, true);
    spy.mockRestore();
    syncBuiltinESMExports();
    const journal = join(f.workspace, ".tracker", "control", "account-deletion.json");
    const plan = AccountDeletionSchema.parse(JSON.parse(readFileSync(journal, "utf8"))); assert.equal(plan.pending, true);
    assert.throws(() => f.machine.readProfileRegistry(), /account-deletion-pending/u);
    if (change === "unknown-member") {
      const unknown = join(f.root, "unknown.txt"); writeFileSync(unknown, "unowned", { mode: 0o600 });
      await assert.rejects(f.restart(), error => error instanceof Error && error.cause instanceof Error && error.cause.message === "account-deletion-membership-changed");
      assert.equal(readFileSync(unknown, "utf8"), "unowned"); assert.equal(existsSync(journal), true);
    } else {
      await f.restart(); assert.equal(existsSync(journal), false); assert.equal(existsSync(f.root), false);
      assert.deepEqual(f.machine.readProfileRegistry().profiles.map(row => row.profileId), []);
    }
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
    await f.close();
  }
});

async function routeFixture(mode: "shared" | "exclusive" = "exclusive", shutdownBackup?: Parameters<typeof composeDashboardApplication>[0]["shutdownBackup"]) {
  const f = await fixture();
  onTestFinished(() => f.close());
  await f.runtime.logout.close();
  if (mode === "shared") f.shareDashboard();
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(f.workspace, name));
  const application = await composeDashboardApplication({ lifetimeLock: f.lifetime, admission: f.machine, isolation: rebuildRuntimeIsolation,
    repoRoot: f.workspace, backendPortOverride: 0, frontendPortOverride: 0, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners,
    ...(shutdownBackup && { shutdownBackup }) });
  onTestFinished(() => application.stop());
  const base = `http://127.0.0.1:${application.port}`;
  return { f, base, stop: () => application.stop() };
}

it.each(["before-drain", "before-plan", "after-plan"] as const)("recovers the erase handoff boundary %s", async boundary => {
  const { f, base, stop } = await routeFixture("exclusive", async () => {});
  syntheticProcessCensus();
  const opened = await fetch(base + "/api/v1/profile/state");
  const active = PublicProfileStateSchema.parse(await opened.json()), credential = opened.headers.get("x-relay-session");
  assert.ok(active.state === "active" && credential);
  const journal = join(f.workspace, ".tracker", "control", "account-deletion.json");
  const before = f.machine.readProfileRegistry(), failure = new Error("synthetic erase handoff interruption");
  const rename = nativeFs.renameSync;
  let operationId: string | undefined;
  const replace = vi.spyOn(nativeFs, "renameSync").mockImplementation((source, target) => {
    if (String(target) === journal && existsSync(journal)) {
      operationId = AccountDeletionIntentSchema.parse(JSON.parse(readFileSync(journal, "utf8"))).operationId;
      if (boundary === "before-plan") throw failure;
    }
    rename(source, target);
  });
  syncBuiltinESMExports();
  const restoreSync = interruptDirectorySync(dirname(journal),
    () => existsSync(journal) && (boundary === "before-drain" || boundary === "after-plan" && operationId !== undefined), failure);
  try {
    const response = await profilePost(base)("delete-account", {
      confirmed: true, expectedProfileId: active.profileId, expectedEpoch: active.epoch,
    }, credential);
    assert.deepEqual(await response.json(), { state: "refused", code: "PROFILE_ACCOUNT_DELETION_REFUSED" });
  } finally {
    restoreSync();
    replace.mockRestore();
    syncBuiltinESMExports();
  }
  const bytes = readFileSync(journal), record: unknown = JSON.parse(bytes.toString("utf8")), stage = journal + ".publication.stage";
  if (boundary === "after-plan") assert.equal(AccountDeletionSchema.parse(record).operationId, operationId);
  else {
    const intent = AccountDeletionIntentSchema.parse(record);
    assert.deepEqual(intent, { schemaVersion: 1, phase: "intent", installationId: before.installationId,
      operationId: intent.operationId, profileId: active.profileId, confirmedEpoch: active.epoch, assistant: "not-needed" });
    const registry = f.machine.readProfileRegistry();
    if (boundary === "before-drain") assert.deepEqual(registry, before);
    else assert.deepEqual([intent.operationId, registry.activeProfileId, registry.sessionGeneration], [operationId, null, active.epoch + 1]);
    assert.equal(f.machine.machine.readProfileOperations().some(entry => entry.operationId === intent.operationId), false);
    if (boundary === "before-plan") assert.equal(AccountDeletionSchema.parse(JSON.parse(readFileSync(stage, "utf8"))).operationId, intent.operationId);
  }
  const keyring = FakeKeyringEntry.snapshot(), head = join(f.machine.stateRoot, "machine", "credential-keys", `${active.profileId}.json`);
  assert.ok(existsSync(head) && existsSync(f.retained));
  await stop();
  if (boundary === "after-plan") {
    await f.restart();
    assert.deepEqual([journal, head, f.retained].map(path => existsSync(path)), [false, false, false]);
  } else {
    await assert.rejects(f.restart(), AccountDeletionIntentUnresolvedError);
    assert.deepEqual(readFileSync(journal), bytes);
    assert.equal(existsSync(stage), false);
    assert.ok(existsSync(head) && existsSync(f.retained));
    assert.deepEqual(FakeKeyringEntry.snapshot(), keyring);
  }
});
function holdStorageHealthReads() {
  const read = vi.mocked(readNotificationHealth), passThrough = read.getMockImplementation();
  assert.ok(passThrough);
  const hold = Promise.withResolvers<void>();
  onTestFinished(() => {
    hold.resolve();
    read.mockImplementation(passThrough);
  });
  read.mockImplementation(async input => {
    await hold.promise;
    return passThrough(input);
  });
  return () => { hold.resolve(); };
}

it("serves confirmed account deletion through the guarded dashboard route and signals an empty machine", async () => {
  const { f, base } = await routeFixture();
  const post = profilePost(base);
  const otherBefore = fixedLayoutEntries(f.otherRoot);
  const opened = await fetch(`${base}/api/v1/profile/state`);
  const active = PublicProfileStateSchema.parse(await opened.json());
  assert.ok(active.state === "active");
  const credential = opened.headers.get("x-relay-session") ?? undefined;
  assert.ok(credential);
  const confirmation = { confirmed: true, expectedProfileId: active.profileId, expectedEpoch: active.epoch };
  assert.equal((await post("delete-account", confirmation, credential, "http://foreign.invalid")).status, 403);
  assert.equal((await post("delete-account", { ...confirmation, confirmed: false }, credential)).status, 400);
  assert.equal((await post("delete-account", { confirmed: true }, credential)).status, 400);
  assert.equal((await post("delete-account", { ...confirmation, expectedEpoch: 0 }, credential)).status, 400);
  assert.equal(f.machine.readProfileRegistry().profiles.length, 1);
  const response = await post("delete-account", confirmation, credential);
  assert.equal(response.status, 200);
  assert.deepEqual(PublicProfileStateSchema.parse(await response.json()), { state: "signed-out", signUpRequired: true });
  assert.equal((await post("delete-account", confirmation, credential)).status, 409);
  assert.equal(existsSync(f.root), false);
  assert.equal(FakeKeyringEntry.snapshot().some(([account]) => account === `Relay:${f.machine.locator.installationId}:${active.profileId}`), false);
  assert.deepEqual(fixedLayoutEntries(f.otherRoot), otherBefore);
  assert.equal(existsSync(f.retained), false);
  assert.equal(existsSync(f.otherRetained), true);
  assert.ok(FakeKeyringEntry.snapshot().some(([account]) => account === `Relay:${f.peer.machine.locator.installationId}:${f.peer.active.profileId}`));
  const fresh = PublicProfileStateSchema.parse(await (await fetch(base + "/api/v1/profile/state")).json());
  assert.ok(fresh.state === "active" && fresh.profileId !== active.profileId && fresh.duoState === "not-set-up");
  assert.equal((await post("delete-account", confirmation, credential)).status, 409);
  assert.equal(f.machine.readProfileRegistry().activeProfileId, fresh.profileId);
});

for (const replacement of ["other-profile", "new-epoch"] as const) it(`refuses stale shared-credential deletion after ${replacement} without touching either account`, async () => {
  const { f, base } = await routeFixture("shared");
  const { tabA, tabB } = sharedProfileCookieTabs(base);
  const old = replacement === "other-profile" ? f.peer.active : f.active;
  const releaseHealth = holdStorageHealthReads(), nextPass = notificationFirstPasses()();
  const opened = await tabB.read();
  assert.ok(opened.headers.get("x-relay-session"));
  const next = PublicProfileStateSchema.parse(await opened.json());
  assert.ok(next.state === "active");
  assert.equal(next.profileId, f.active.profileId);
  const confirmation = { confirmed: true, expectedProfileId: old.profileId,
    expectedEpoch: replacement === "other-profile" ? next.epoch : old.epoch };
  if (replacement === "other-profile") assert.notEqual(next.profileId, old.profileId);
  else { assert.equal(next.profileId, old.profileId); assert.notEqual(next.epoch, old.epoch); }
  assert.deepEqual(PublicProfileStateSchema.parse(await (await tabA.read()).json()), next);
  releaseHealth();
  assert.equal(await nextPass, "completed");
  const logs = join(f.machine.stateRoot, "logs");
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  for (const owner of [f, f.peer]) {
    const key = `Relay:${owner.machine.locator.installationId}:${owner.active.profileId}`;
    assert.ok(FakeKeyringEntry.snapshot().some(([account]) => account === key));
    assert.ok(existsSync(join(owner.root, "credentials", "protected.json")));
    for (const directory of ["credential-keys", "duo-credentials"]) {
      assert.ok(existsSync(join(owner.machine.stateRoot, "machine", directory, `${owner.active.profileId}.json`)));
    }
  }
  const snapshot = () => ({ registry: f.machine.readProfileRegistry(),
    peerFiles: fixedLayoutEntries(f.peer.machine.stateRoot), peerControl: fixedLayoutEntries(join(f.peer.workspace, ".tracker", "control")),
    files: fixedLayoutEntries(f.machine.stateRoot).filter(entry => !entry.path.endsWith("state.db-shm") && entry.path !== "logs/boot.jsonl"),
    keyringDigest: createHash("sha256").update(JSON.stringify(FakeKeyringEntry.snapshot())).digest("hex") });
  const before = snapshot(); assert.equal(existsSync(f.retained), true); assert.equal(existsSync(f.otherRetained), true);
  const control = join(f.workspace, ".tracker", "control"), controlBefore = fixedLayoutEntries(control);

  const response = await tabA.post("delete-account", confirmation);

  assert.equal(response.status, 409);
  assert.deepEqual(PublicProfileStateSchema.parse(await response.json()), { state: "refused", code: "PROFILE_SESSION_STALE" });
  assert.equal(response.headers.get("x-relay-session"), null);
  assert.deepEqual(snapshot(), before, "stale confirmation changed profile, backup, credential or journal authority");
  assert.deepEqual(fixedLayoutEntries(control), controlBefore, "stale confirmation changed installation control or journals");
  const bootLog = join(logs, "boot.jsonl");
  assert.equal(privatePathRejects(logs, fileStatus(logs), "directory-0700"), false);
  assert.equal(privatePathRejects(bootLog, fileStatus(bootLog), "file-0600"), false);
  const fault = TimelineAppendSchema.parse(JSON.parse(readFileSync(bootLog, "utf8")));
  assert.ok(fault.payload.kind === "debug");
  assert.deepEqual([fault.payload.event.code, fault.payload.event.area, fault.payload.event.reason],
    ["PROFILE_SESSION_STALE", "profile-request", "operation-refused"]);
  const stillActive = await tabB.read();
  assert.equal(stillActive.headers.get("x-relay-session"), null);
  assert.deepEqual(PublicProfileStateSchema.parse(await stillActive.json()), next);
  assert.equal(existsSync(f.retained), true);
  assert.equal(existsSync(f.otherRetained), true);
});

it("refuses deletion before effects when a shared installation upgrade backup retains the person", async () => {
  const f = await fixture();
  try {
    const archive = join(f.workspace, ".tracker", "control", "profile-control-upgrades", `00000000-0000-4000-8000-000000000001.${f.active.profileId}.authority`);
    mkdirSync(archive, { recursive: true, mode: 0o700 });
    const head = join(f.machine.stateRoot, "machine", "credential-keys", `${f.active.profileId}.json`), before = readFileSync(head);
    assert.throws(() => f.runtime.storage.settlement.deleteLoggedOutAccount(f.operationId));
    assert.deepEqual(readFileSync(head), before); assert.equal(existsSync(f.retained), true);
    assert.equal(existsSync(join(f.workspace, ".tracker", "control", "account-deletion.json")), false);
    assert.equal(f.machine.readProfileRegistry().profiles.length, 1);
  } finally { await f.close(); }
});

function insertUnresolvedWrite(root: string) {
  const database = new DatabaseSync(join(root, "state.db"));
  try {
    const intent = WRITE_INTENT_ATTEMPTING;
    database.prepare("INSERT INTO write_intents (id,system,idempotency_key,idempotency_key_digest,status,generation,run_id,payload_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(intent.writeIntentId, intent.system, intent.idempotencyKey, intent.idempotencyKeyDigest, intent.status, intent.generation,
        intent.runId, JSON.stringify(intent), intent.createdAt, intent.updatedAt);
  } finally { database.close(); }
}

it("preserves the login-free profile and backup while a write is unresolved", async () => {
  const { f, operation, root, backup, journal, hasKey } = await loginFreeInstallation();
  insertUnresolvedWrite(root);
  assert.throws(() => f.runtime.storage.settlement.deleteLoggedOutAccount(operation),
    error => error instanceof Error && error.cause instanceof Error && error.cause.message === "account-deletion-unresolved-write");
  assert.equal(hasKey(), true);
  assert.equal(existsSync(backup), true);
  assert.equal(existsSync(journal), false);
});

it("keeps UNKNOWN write evidence and credentials instead of deleting an unresolved account", async () => {
  const f = await fixture();
  try {
    insertUnresolvedWrite(f.root);
    const head = join(f.machine.stateRoot, "machine", "credential-keys", `${f.active.profileId}.json`), before = readFileSync(head);
    assert.throws(() => f.runtime.storage.settlement.deleteLoggedOutAccount(f.operationId), error => error instanceof Error && error.cause instanceof Error && error.cause.message === "account-deletion-unresolved-write");
    assert.deepEqual(readFileSync(head), before); assert.equal(existsSync(f.retained), true);
    assert.equal(existsSync(join(f.workspace, ".tracker", "control", "account-deletion.json")), false);
  } finally { await f.close(); }
});

it.each(["captured", "changed"] as const)("checks the %s marker 10 verifier before cold deletion recovery", async state => {
  syntheticProcessCensus();
  const f = await fixture(), unlink = nativeFs.unlinkSync;
  const spy = vi.spyOn(nativeFs, "unlinkSync").mockImplementation(path => {
    if (String(path) === f.retained) throw new Error("synthetic erasure interruption");
    unlink(path);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => f.runtime.storage.settlement.deleteLoggedOutAccount(f.operationId));
    spy.mockRestore();
    syncBuiltinESMExports();
    const journal = join(f.workspace, ".tracker", "control", "account-deletion.json");
    const plan = AccountDeletionSchema.parse(JSON.parse(readFileSync(journal, "utf8")));
    const root = f.machine.stateRoot, verifier = join(root, "machine", "profile-verifiers.json");
    const restart = f.restart(() => {
      const { prior: priorDocument } = stoppedLoginStore(root, f.workspace);
      const document = StoppedRegistryV5Schema.parse({ ...plan.document, schemaVersion: 5 });
      const priorVerifiers = ProfileVerifierDocumentSchema.parse(JSON.parse(readFileSync(verifier, "utf8")));
      const verifiers = ProfileVerifierDocumentSchema.parse({ schemaVersion: 1, profiles: [] });
      assert.equal(priorVerifiers.profiles.length, 1);
      writeFileSync(journal, JSON.stringify({ ...plan, priorDocument, document, priorVerifiers, verifiers }));
      if (state === "changed") writeFileSync(verifier, JSON.stringify(verifiers));
    });
    if (state === "changed") {
      await assert.rejects(restart, error => error instanceof Error && error.cause instanceof Error && error.cause.message === "account-deletion-control-changed");
      assert.ok(existsSync(f.retained));
      assert.ok(existsSync(journal));
      assert.ok(existsSync(verifier));
      return;
    }
    await restart;
    assert.equal(existsSync(f.root), false);
    assert.equal(existsSync(journal), false);
    assert.equal(existsSync(verifier), false);
    assert.deepEqual(f.machine.readProfileRegistry(), plan.document);
    await f.restart();
    assert.deepEqual(f.machine.readProfileRegistry(), plan.document);
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
    await f.close();
  }
});
