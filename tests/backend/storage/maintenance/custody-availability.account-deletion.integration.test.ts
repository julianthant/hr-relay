import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import nativeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it, vi } from "vitest";
import { composeDashboardApplication } from "../../../../src/backend/app/composition/dashboard/compose.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { createProfileRegistry } from "../../../../src/backend/profiles/registry.js";
import { StorageMaintenanceCustodyUnavailableError } from "../../../../src/backend/storage/maintenance/custody-availability.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { PublicProfileStateSchema } from "../../../../src/models/profiles/public-profile.js";
import { healthyRuntimePreflightRunners } from "../../../support/fixtures/preflight-seams.js";
import { boundProfileCredentials, createBoundProfileFixture, syntheticOnboardingDuo } from "../../../support/helpers/admission-fixture.js";
import { FakeKeyringEntry } from "../../../support/helpers/credential-keychain-fake.js";
import { publicProfileShellFixture, seedHistoricalPerson } from "../../../support/helpers/backend/public-profile-shell.js";
import { notificationFirstPasses } from "../../../support/helpers/dashboard/notification-first-passes.js";
import { completeKeyOnboarding, sharedProfileCookieTabs } from "../../../support/helpers/dashboard/shared-profile-cookie-tabs.js";
import { clock, files, parkedUnknown } from "./custody-availability.custody-files.js";

const host = vi.hoisted(() => ({ platform: "win32" }));
vi.mock("node:os", async actual => ({ ...await actual<typeof import("node:os")>(), platform: () => host.platform }));
const originalArgv = [...process.argv];
afterEach(() => {
  host.platform = "win32";
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  process.argv.splice(0, process.argv.length, ...originalArgv);
});

it("refuses direct Windows account deletion before credential capture and preserves all profile files", async () => {
  const f = await createBoundProfileFixture();
  const profileId = f.admission.profileBinding.profileId;
  const database = AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "deletion-unknown-preserved" },
    { clock, credentials: boundProfileCredentials(f.admission) });
  parkedUnknown(database, f.path, f.stateRoot); database.close();
  const epoch = createProfileRegistry(f.machine).advanceSession(null);
  f.admission.release();
  const keyPath = join(f.machine.stateRoot, "machine", "credential-keys", `${profileId}.json`);
  const before = files(f.workspace), open = nativeFs.openSync;
  let credentialOpens = 0;
  const observed = vi.spyOn(nativeFs, "openSync").mockImplementation((...args) => {
    if (String(args[0]) === keyPath) credentialOpens++;
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    let failure: unknown;
    try { f.machine.machine.deleteProfileAccount(profileId, epoch); } catch (error) { failure = error; }
    assert.equal(credentialOpens, 0, "unavailable account deletion must refuse before reading the credential head");
    observed.mockRestore(); syncBuiltinESMExports();
    assert.deepEqual(files(f.workspace), before);
    assert.equal(failure instanceof Error && "code" in failure && failure.code, "STORAGE_MAINTENANCE_CUSTODY_UNAVAILABLE");
  } finally { observed.mockRestore(); syncBuiltinESMExports(); await f.close(); }
});

it("refuses authenticated Windows account deletion without logging out and keeps ordinary logout usable", async () => {
  const f = await createBoundProfileFixture({ sharedMachine: true });
  const application = await composeDashboardApplication({ lifetimeLock: f.lifetime, admission: f.machine,
    isolation: rebuildRuntimeIsolation, repoRoot: process.cwd(), backendPortOverride: 0, frontendPortOverride: 0,
    env: {}, clock, preflightRunnerFactory: healthyRuntimePreflightRunners });
  const base = `http://127.0.0.1:${application.port}`;
  const post = (path: string, body: unknown, credential?: string) => fetch(`${base}${path}`, { method: "POST",
    headers: { "content-type": "application/json", origin: base, ...(credential === undefined ? {} : { "x-relay-session": credential }) }, body: JSON.stringify(body) });
  try {
    let healthOutcome: string | undefined;
    void notificationFirstPasses()().then(outcome => { healthOutcome = outcome; });
    const login = await post("/api/v1/profile/sign-in", { email: "fixture@ucsd.edu", password: "disposable-fixture-password" });
    const active = PublicProfileStateSchema.parse(await login.json()); assert.ok(active.state === "active");
    const credential = login.headers.get("x-relay-session"); assert.ok(credential);
    await vi.waitFor(() => {
      assert.equal(healthOutcome, "completed");
      using state = new DatabaseSync(f.path, { readOnly: true });
      assert.ok(state.prepare("SELECT 1 FROM notification_states WHERE id='wal-growth'").get());
    }, { timeout: 5_000 });
    const durableAccountFiles = () => Object.fromEntries(Object.entries(files(f.workspace)).filter(([path]) =>
      path !== ".tracker/data/logs/boot.jsonl" && !path.endsWith("state.db-shm")));
    const before = durableAccountFiles(), profile = f.machine.readProfileRegistry();
    const deletion = await post("/api/v1/profile/delete-account", { confirmed: true, expectedProfileId: active.profileId, expectedEpoch: active.epoch }, credential);
    assert.equal(deletion.status, 409);
    assert.deepEqual(PublicProfileStateSchema.parse(await deletion.json()), { state: "refused", code: "PROFILE_ACCOUNT_DELETION_REFUSED" });
    assert.deepEqual(f.machine.readProfileRegistry(), profile);
    assert.deepEqual(durableAccountFiles(), before, "refused deletion must not publish logout or erase credentials");
    assert.equal((await fetch(`${base}/api/v1/bootstrap`, { headers: { "x-relay-session": credential } })).status, 200);
    const logout = await post("/api/v1/profile/logout", {}, credential);
    assert.deepEqual(PublicProfileStateSchema.parse(await logout.json()), { state: "signed-out", signUpRequired: false });
  } finally {
    await application.stop().catch((error: unknown) => { assert.ok(error instanceof StorageMaintenanceCustodyUnavailableError); });
    await f.close();
  }
});

it.each(["other-profile", "new-epoch"] as const)("refuses stale shared-credential %s deletion before Windows custody admission", async replacement => {
  const f = await publicProfileShellFixture(undefined, "shared");
  const application = await composeDashboardApplication({ lifetimeLock: f.lifetime, admission: f.machine,
    isolation: rebuildRuntimeIsolation, repoRoot: f.root, backendPortOverride: 0, frontendPortOverride: 0,
    env: {}, clock, onboardingDuo: syntheticOnboardingDuo(), preflightRunnerFactory: healthyRuntimePreflightRunners });
  const { tabA, tabB } = sharedProfileCookieTabs(`http://127.0.0.1:${application.port}`);
  const nextFirstPass = notificationFirstPasses(), oldPass = nextFirstPass();
  try {
    const draft = PublicProfileStateSchema.parse(await (await tabA.post("sign-up", {
      firstName: "First", lastName: "Fixture", email: "fixture@ucsd.edu", password: "disposable-fixture-password",
      ucpathUsername: "fixture@ucsd.edu", ucpathPassword: "disposable-fixture-password",
    })).json());
    assert.ok(draft.state === "onboarding");
    await completeKeyOnboarding(tabA, draft.operationId);
    const old = PublicProfileStateSchema.parse(await (await tabA.read()).json());
    assert.ok(old.state === "active");
    assert.equal(await oldPass, "completed");
    const confirmation = { confirmed: true, expectedProfileId: old.profileId, expectedEpoch: old.epoch };
    assert.deepEqual(PublicProfileStateSchema.parse(await (await tabB.post("logout", {})).json()), { state: "signed-out", signUpRequired: false });
    const nextPass = nextFirstPass();
    const login = { email: replacement === "other-profile" ? "other@ucsd.edu" : "fixture@ucsd.edu", password: "disposable-fixture-password" };
    if (replacement === "other-profile") await seedHistoricalPerson(f.machine, login);
    assert.equal((await tabB.post("sign-in", login)).status, 200);
    const next = PublicProfileStateSchema.parse(await (await tabB.read()).json()); assert.ok(next.state === "active");
    if (replacement === "other-profile") assert.notEqual(next.profileId, old.profileId);
    else { assert.equal(next.profileId, old.profileId); assert.notEqual(next.epoch, old.epoch); }
    assert.deepEqual(PublicProfileStateSchema.parse(await (await tabA.read()).json()), next);
    assert.equal(await nextPass, "completed");
    const snapshot = () => ({ registry: f.machine.readProfileRegistry(),
      files: Object.fromEntries(Object.entries(files(f.root)).filter(([path]) => path !== ".tracker/data/logs/boot.jsonl" && !path.endsWith("state.db-shm"))),
      keyringDigest: createHash("sha256").update(JSON.stringify(FakeKeyringEntry.snapshot())).digest("hex") });
    const before = snapshot();

    const deletion = await tabA.post("delete-account", confirmation);

    assert.equal(deletion.status, 409);
    assert.deepEqual(PublicProfileStateSchema.parse(await deletion.json()), { state: "refused", code: "PROFILE_SESSION_STALE" });
    assert.equal(deletion.headers.get("x-relay-session"), null);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(PublicProfileStateSchema.parse(await (await tabB.read()).json()), next);
  } finally {
    await application.stop().catch((error: unknown) => { assert.ok(error instanceof StorageMaintenanceCustodyUnavailableError); });
    f.machine.release();
    nativeFs.rmSync(f.root, { recursive: true, force: true });
  }
});
