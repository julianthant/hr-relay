import { readyPublicSignUp } from "../../../support/helpers/backend/public-profile-shell.js";
import { BOUND_FIXTURE_SIGN_IN, finishProfileOnboarding } from "../../../support/helpers/fixture-onboarding.js";
import { profileProcessQuery } from "../../../../src/backend/storage/maintenance/process-closure.js";
import { fixturePerson } from "../../../support/helpers/backend/historical-profile.js";
import { DatabaseSync } from "node:sqlite";
import { WRITE_INTENT_ATTEMPTING } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { composeDashboardApplication } from "../../../../src/backend/app/composition/dashboard/compose.js";
import { healthyRuntimePreflightRunners } from "../../../support/fixtures/preflight-seams.js";
import { PublicProfileStateSchema } from "../../../../src/models/profiles/public-profile.js";
import { TimelineAppendSchema } from "../../../../src/models/events/timeline.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import nativeFs, { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, onTestFinished, vi } from "vitest";
import { composeProfileRuntime } from "../../../../src/backend/app/composition/profile-runtime.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { AccountDeletionSchema } from "../../../../src/backend/storage/maintenance/account-deletion.js";
import { fixedLayoutEntries } from "../../../../src/backend/storage/maintenance/fixed-layout.js";
import { fileStatus } from "../../../../src/backend/storage/file-identity.js";
import { privatePathRejects } from "../../../../src/backend/storage/private-path.js";
import { ProfileVerifierDocumentSchema } from "../../../../src/models/profiles/profile.js";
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

async function installation() {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "account-deletion-")));
  let lifetime = await RuntimeLifetimeLock.acquire(0), machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  mkdirSync(join(workspace, rebuildRuntimeIsolation.processLockRoot), { recursive: true, mode: 0o700 });
  let email = "other@ucsd.edu";
  const runtime = composeProfileRuntime({ admission: machine, clock: systemClock, hostFacts: { primaryDisplay: null }, onboardingDuo: syntheticOnboardingDuo() });
  async function signUp(address: string) {
    email = address;
    const active = await fixturePerson(machine, runtime.storage.session, { firstName: "Fixture", lastName: "Operator", email,
      password: "disposable-fixture-password", createdAt: systemClock.now().toISOString() });
    if (active.state !== "active") throw new Error("actual signup required"); return active;
  }
  async function logOut(active: Awaited<ReturnType<typeof signUp>>) {
    await runtime.logout.drainForLogout(active.token);
    const pending = runtime.storage.session.logOut(active.token, { at: systemClock.now().toISOString() });
    if (pending.state !== "cancelling" || pending.operationId === undefined) throw new Error("actual logout required");
    await runtime.logout.awaitClosurePreparation(active.profileId);
    assert.equal(runtime.storage.session.resumeLogout(pending.operationId).state, "signed-out"); return pending.operationId;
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
    async restart() {
      await runtime.logout.close(); machine.release(); await lifetime.close();
      lifetime = await RuntimeLifetimeLock.acquire(0); machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
    },
    async close() { await runtime.logout.close(); machine.release(); await lifetime.close(); rmSync(workspace, { recursive: true, force: true }); } };
}

async function fixture() {
  const setup = await installation();
  const { signUp, retainBackup, logOut, machine } = setup;
  const other = await signUp("other@ucsd.edu"), otherRetained = await retainBackup(other); await logOut(other);
  const active = await signUp("fixture@ucsd.edu");
  const root = join(machine.stateRoot, "profiles", active.profileId), otherRoot = join(machine.stateRoot, "profiles", other.profileId);
  const retained = await retainBackup(active), operationId = await logOut(active);
  return Object.assign(setup, { active, other, root, otherRoot, operationId, retained, otherRetained });
}

function syntheticProcessCensus() {
  const query = vi.spyOn(profileProcessQuery, "spawnSync").mockImplementation(command => ({ pid: 0, output: [], stderr: "", status: 0, signal: null,
    stdout: command === "/bin/ps" ? " 1 synthetic-proof\n" : "p1\nfcwd\ntDIR\nn/synthetic-other-root\n" }));
  onTestFinished(() => { query.mockRestore(); });
}

it("requires current confirmation to erase a login-free profile through the dashboard and set up again", async () => {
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
  const first = await readyPublicSignUp(base, "confirmed", null), response = await first.finish();
  const active = PublicProfileStateSchema.parse(await response.json());
  assert.ok(active.state === "active");
  const credential = response.headers.get("x-relay-session");
  assert.ok(credential);
  const confirmation = { confirmed: true, expectedProfileId: active.profileId, expectedEpoch: active.epoch };
  const path = "/api/v1/profile/delete-account";
  assert.equal((await first.post(path, confirmation)).status, 409);
  assert.equal((await first.post(path, { ...confirmation, expectedEpoch: active.epoch + 1 }, credential)).status, 409);
  assert.equal((await first.post(path, { ...confirmation, confirmed: false }, credential)).status, 400);
  const erased = await first.post(path, confirmation, credential);
  assert.equal(erased.status, 200);
  assert.deepEqual(await erased.json(), { state: "signed-out", signUpRequired: true });
  const second = await readyPublicSignUp(base, "confirmed", null);
  const next = PublicProfileStateSchema.parse(await (await second.finish()).json());
  assert.ok(next.state === "active");
  assert.notEqual(next.profileId, active.profileId);
});

async function loginFreeInstallation() {
  const f = await installation();
  onTestFinished(() => f.close());
  syntheticProcessCensus();
  const session = f.runtime.storage.session;
  const setup = () => finishProfileOnboarding(session, session.signUp({ firstName: "Fixture", lastName: "Operator",
    createdAt: systemClock.now().toISOString(), ucpathUsername: BOUND_FIXTURE_SIGN_IN.email, ucpathPassword: BOUND_FIXTURE_SIGN_IN.password }));
  const active = await setup();
  assert.equal(active.state, "active");
  const backup = await f.retainBackup(active);
  const operation = await f.logOut(active);
  const journal = join(f.workspace, ".tracker", "control", "account-deletion.json");
  const root = join(f.machine.stateRoot, "profiles", active.profileId);
  const key = `Relay:${f.machine.locator.installationId}:${active.profileId}`;
  const hasKey = () => FakeKeyringEntry.snapshot().some(([account]) => account === key);
  assert.equal(hasKey(), true);
  return { f, session, setup, active, operation, backup, journal, root, hasKey };
}

it("erases a login-free profile and permits fresh setup", async () => {
  const { f, session, setup, active, operation, backup, journal, root, hasKey } = await loginFreeInstallation();
  assert.throws(() => session.deleteLoggedOutAccount("foreign"), { code: "PROFILE_SESSION_STALE" });
  assert.equal(existsSync(journal), false);
  assert.equal(existsSync(backup), true);
  session.deleteLoggedOutAccount(operation);
  assert.equal(hasKey(), false);
  assert.equal(existsSync(root), false);
  assert.equal(existsSync(journal), false);
  assert.equal(existsSync(backup), false);
  assert.deepEqual(f.machine.readProfileRegistry().profiles, []);
  const next = await setup();
  assert.equal(next.state, "active");
  assert.notEqual(next.profileId, active.profileId);
});

it("resumes login-free erasure after interruption with a verified backup", async () => {
  const { f, session, operation, backup, journal, root, hasKey } = await loginFreeInstallation();
  const unlink = nativeFs.unlinkSync;
  const stop = vi.spyOn(nativeFs, "unlinkSync").mockImplementation(path => {
    if (String(path) === backup) throw new Error("synthetic erasure interruption");
    unlink(path);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => session.deleteLoggedOutAccount(operation), { code: "PROFILE_ACCOUNT_DELETION_REFUSED" }); }
  finally {
    stop.mockRestore();
    syncBuiltinESMExports();
  }
  assert.equal(hasKey(), false);
  assert.equal(existsSync(backup), true);
  const plan = AccountDeletionSchema.parse(JSON.parse(readFileSync(journal, "utf8")));
  assert.equal(plan.pending, true);
  assert.deepEqual(plan.priorVerifiers.profiles, []);
  assert.deepEqual(plan.verifiers, plan.priorVerifiers);
  await f.restart();
  assert.equal(existsSync(journal), false);
  assert.equal(existsSync(root), false);
  assert.deepEqual(f.machine.readProfileRegistry().profiles, []);
});

it("refuses erasure before effects when a paired verifier is missing", async () => {
  const f = await installation();
  onTestFinished(() => f.close());
  const active = await f.signUp(BOUND_FIXTURE_SIGN_IN.email);
  const backup = await f.retainBackup(active), operation = await f.logOut(active);
  const path = join(f.machine.stateRoot, "machine", "profile-verifiers.json");
  const document = ProfileVerifierDocumentSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  assert.deepEqual(document.profiles.map(row => row.profileId), [active.profileId]);
  writeFileSync(path, JSON.stringify({ ...document, profiles: [] }));
  const before = fixedLayoutEntries(f.machine.stateRoot);
  assert.throws(() => f.runtime.storage.session.deleteLoggedOutAccount(operation),
    error => error instanceof Error && error.cause instanceof Error && error.cause.message === "account-deletion-verifier-missing");
  assert.deepEqual(fixedLayoutEntries(f.machine.stateRoot), before);
  assert.equal(existsSync(backup), true);
  assert.equal(existsSync(join(f.workspace, ".tracker", "control", "account-deletion.json")), false);
});

it("deletes only the confirmed logged-out account, including native key and local backups", async () => {
  const f = await fixture();
  try {
    const other = fixedLayoutEntries(f.otherRoot), key = `Relay:${f.machine.locator.installationId}:${f.active.profileId}`;
    assert.ok(FakeKeyringEntry.snapshot().some(([account]) => account === key));
    assert.throws(() => f.runtime.storage.session.deleteLoggedOutAccount("foreign"));
    f.runtime.storage.session.deleteLoggedOutAccount(f.operationId);
    assert.equal(existsSync(f.root), false); assert.equal(existsSync(f.retained), false);
    for (const directory of ["credential-keys", "duo-credentials"]) assert.equal(existsSync(join(f.machine.stateRoot, "machine", directory, `${f.active.profileId}.json`)), false);
    assert.equal(FakeKeyringEntry.snapshot().some(([account]) => account === key), false);
    assert.deepEqual(fixedLayoutEntries(f.otherRoot), other);
    assert.deepEqual(f.machine.readProfileRegistry().profiles.map(row => row.profileId), [f.other.profileId]);
    const verifiers = ProfileVerifierDocumentSchema.parse(JSON.parse(readFileSync(join(f.machine.stateRoot, "machine", "profile-verifiers.json"), "utf8")));
    assert.deepEqual(verifiers.profiles.map(row => row.profileId), [f.other.profileId]);
    assert.equal(f.runtime.storage.session.signIn({ email: "fixture@ucsd.edu", password: "disposable-fixture-password", at: systemClock.now().toISOString() }).state, "refused");
    await f.restart(); assert.deepEqual(f.machine.readProfileRegistry().profiles.map(row => row.profileId), [f.other.profileId]);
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
    assert.throws(() => f.runtime.storage.session.deleteLoggedOutAccount(f.operationId)); assert.equal(stopped, true);
    spy.mockRestore(); syncBuiltinESMExports();
    const journal = join(f.workspace, ".tracker", "control", "account-deletion.json");
    const plan = AccountDeletionSchema.parse(JSON.parse(readFileSync(journal, "utf8"))); assert.equal(plan.pending, true);
    assert.throws(() => f.machine.readProfileRegistry(), /account-deletion-pending/u);
    if (change === "unknown-member") {
      const unknown = join(f.root, "unknown.txt"); writeFileSync(unknown, "unowned", { mode: 0o600 });
      await assert.rejects(f.restart(), error => error instanceof Error && error.cause instanceof Error && error.cause.message === "account-deletion-membership-changed");
      assert.equal(readFileSync(unknown, "utf8"), "unowned"); assert.equal(existsSync(journal), true);
    } else {
      await f.restart(); assert.equal(existsSync(journal), false); assert.equal(existsSync(f.root), false);
      assert.deepEqual(f.machine.readProfileRegistry().profiles.map(row => row.profileId), [f.other.profileId]);
    }
  } finally { spy.mockRestore(); syncBuiltinESMExports(); await f.close(); }
});

async function routeFixture() {
  const f = await fixture();
  onTestFinished(() => f.close());
  await f.runtime.logout.close();
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(f.workspace, name));
  const application = await composeDashboardApplication({ lifetimeLock: f.lifetime, admission: f.machine, isolation: rebuildRuntimeIsolation,
    repoRoot: f.workspace, backendPortOverride: 0, frontendPortOverride: 0, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners });
  onTestFinished(() => application.stop());
  const base = `http://127.0.0.1:${application.port}`;
  return { f, base };
}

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
  const post = (path: string, body: unknown, credential?: string, origin = base) => fetch(`${base}/api/v1/profile/${path}`, {
    method: "POST", headers: { origin, "content-type": "application/json", ...(credential === undefined ? {} : { "x-relay-session": credential }) }, body: JSON.stringify(body),
  });
  for (const email of ["fixture@ucsd.edu", "other@ucsd.edu"]) {
    const login = await post("sign-in", { email, password: "disposable-fixture-password" });
    const active = PublicProfileStateSchema.parse(await login.json()); assert.ok(active.state === "active");
    const confirmation = { confirmed: true, expectedProfileId: active.profileId, expectedEpoch: active.epoch };
    const otherBefore = email === "fixture@ucsd.edu" ? fixedLayoutEntries(f.otherRoot) : undefined;
    const credential = login.headers.get("x-relay-session") ?? undefined; assert.ok(credential);
    assert.equal((await post("delete-account", confirmation, credential, "http://foreign.invalid")).status, 403);
    assert.equal((await post("delete-account", { ...confirmation, confirmed: false }, credential)).status, 400);
    assert.equal((await post("delete-account", { confirmed: true }, credential)).status, 400);
    assert.equal((await post("delete-account", { ...confirmation, expectedEpoch: 0 }, credential)).status, 400);
    assert.equal(f.machine.readProfileRegistry().profiles.length, email === "fixture@ucsd.edu" ? 2 : 1);
    const response = await post("delete-account", confirmation, credential); assert.equal(response.status, 200);
    assert.deepEqual(PublicProfileStateSchema.parse(await response.json()), { state: "signed-out", signUpRequired: email === "other@ucsd.edu" });
    assert.equal((await post("delete-account", confirmation, credential)).status, 409);
    assert.equal(existsSync(email === "fixture@ucsd.edu" ? f.root : f.otherRoot), false);
    assert.equal(FakeKeyringEntry.snapshot().some(([account]) => account === `Relay:${f.machine.locator.installationId}:${active.profileId}`), false);
    if (otherBefore !== undefined) {
      assert.deepEqual(fixedLayoutEntries(f.otherRoot), otherBefore);
      assert.equal(existsSync(f.retained), false);
      assert.equal(existsSync(f.otherRetained), true);
      assert.ok(FakeKeyringEntry.snapshot().some(([account]) => account === `Relay:${f.machine.locator.installationId}:${f.other.profileId}`));
    }
  }
  assert.deepEqual(PublicProfileStateSchema.parse(await (await fetch(`${base}/api/v1/profile/state`)).json()), { state: "signed-out", signUpRequired: true });
});

for (const replacement of ["other-profile", "new-epoch"] as const) it(`refuses stale shared-credential deletion after ${replacement} without touching either account`, async () => {
  const { f, base } = await routeFixture();
  const { tabA, tabB } = sharedProfileCookieTabs(base);
  const nextFirstPass = notificationFirstPasses(), oldPass = nextFirstPass();
  const old = PublicProfileStateSchema.parse(await (await tabA.post("sign-in", { email: "fixture@ucsd.edu", password: "disposable-fixture-password" })).json());
  assert.ok(old.state === "active");
  assert.equal(await oldPass, "completed");
  const confirmation = { confirmed: true, expectedProfileId: old.profileId, expectedEpoch: old.epoch };
  assert.deepEqual(PublicProfileStateSchema.parse(await (await tabB.post("logout", {})).json()), { state: "signed-out", signUpRequired: false });
  const releaseHealth = holdStorageHealthReads(), nextPass = nextFirstPass();
  const next = PublicProfileStateSchema.parse(await (await tabB.post("sign-in", {
    email: replacement === "other-profile" ? "other@ucsd.edu" : "fixture@ucsd.edu", password: "disposable-fixture-password",
  })).json());
  assert.ok(next.state === "active");
  if (replacement === "other-profile") assert.notEqual(next.profileId, old.profileId);
  else { assert.equal(next.profileId, old.profileId); assert.notEqual(next.epoch, old.epoch); }
  assert.deepEqual(PublicProfileStateSchema.parse(await (await tabA.read()).json()), next);
  releaseHealth();
  assert.equal(await nextPass, "completed");
  const logs = join(f.machine.stateRoot, "logs");
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const snapshot = () => ({ registry: f.machine.readProfileRegistry(),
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
  assert.deepEqual(PublicProfileStateSchema.parse(await (await tabB.read()).json()), next);
  assert.equal(existsSync(f.retained), true);
  assert.equal(existsSync(f.otherRetained), true);
});

it("refuses deletion before effects when a shared installation upgrade backup retains the person", async () => {
  const f = await fixture();
  try {
    const archive = join(f.workspace, ".tracker", "control", "profile-control-upgrades", `00000000-0000-4000-8000-000000000001.${f.active.profileId}.authority`);
    mkdirSync(archive, { recursive: true, mode: 0o700 });
    const head = join(f.machine.stateRoot, "machine", "credential-keys", `${f.active.profileId}.json`), before = readFileSync(head);
    assert.throws(() => f.runtime.storage.session.deleteLoggedOutAccount(f.operationId));
    assert.deepEqual(readFileSync(head), before); assert.equal(existsSync(f.retained), true);
    assert.equal(existsSync(join(f.workspace, ".tracker", "control", "account-deletion.json")), false);
    assert.equal(f.machine.readProfileRegistry().profiles.length, 2);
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
  const { session, operation, root, backup, journal, hasKey } = await loginFreeInstallation();
  insertUnresolvedWrite(root);
  assert.throws(() => session.deleteLoggedOutAccount(operation),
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
    assert.throws(() => f.runtime.storage.session.deleteLoggedOutAccount(f.operationId), error => error instanceof Error && error.cause instanceof Error && error.cause.message === "account-deletion-unresolved-write");
    assert.deepEqual(readFileSync(head), before); assert.equal(existsSync(f.retained), true);
    assert.equal(existsSync(join(f.workspace, ".tracker", "control", "account-deletion.json")), false);
  } finally { await f.close(); }
});
