import { OfflineAuthorityRestoreService } from "../../../../src/backend/storage/sqlite/offline-restore.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { runtimeLifetimeLock } from "../../../support/helpers/backend/runtime-lifetime.js";
import { runLogoutSettlementCase } from "../../../support/helpers/credential-source-retention.js";
import { syntheticOnboardingDuo, finishProfileOnboarding, boundProfileCredentials, createBoundProfileFixture, withFixtureUcpath } from "../../../support/helpers/admission-fixture.js";
import assert from "node:assert/strict";
import * as accounts from "../../../../src/backend/accounts/chatgpt-account-service.js";
import { createSettingsApplicationExecutor } from "../../../../src/backend/runs/commands/settings-service.js";
import { executeSettingsCommand } from "../../../../src/backend/runs/commands/settings-command.js";
import { SETTINGS_SCHEMA_HASH, deriveSettingsPatchFingerprint } from "../../../../src/models/config/settings.js";
import { ProtectedSettingsApplyInputSchema, PROTECTED_SETTINGS_SCHEMA_HASH } from "../../../../src/models/config/protected-settings.js";
import { randomUUID } from "node:crypto";
import { copyFileSync, readFileSync, readdirSync, statSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, vi } from "vitest";
import { composeProfileRuntime, composeSelectedProfileStorage } from "../../../../src/backend/app/composition/profile-runtime.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { createCredentialStore } from "../../../../src/backend/storage/configuration/credential-store.js";
import { ChatGptCredentialRecordSchema, createChatGptCredentialRepository } from "../../../../src/backend/storage/configuration/chatgpt-credential-repository.js";
import { createProfileRegistry } from "../../../../src/backend/profiles/registry.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { readProfileIdentity } from "../../../../src/models/config/secrets.js";


function credentialSnapshot(path: string) {
  const { dev, ino, size, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
  return { bytes: readFileSync(path), dev, ino, size, mtimeNs, ctimeNs, entries: readdirSync(dirname(path)).sort() };
}

it("composes actual selected resources without transport and revokes retained ordinary producers while preserving database custody", async () => {
  const f = await createBoundProfileFixture();
  const clock = manualClock(new Date("2026-10-21T12:00:00.000Z"));
  const hostFacts = { primaryDisplay: null };
  const transport = vi.spyOn(globalThis, "fetch").mockImplementation(() => { throw new Error("transport is forbidden in selected-context proof"); });
  const credentials = boundProfileCredentials(f.admission);
  const repository = createChatGptCredentialRepository({ admission: f.admission, stateRoot: f.stateRoot });
  let context: ReturnType<typeof composeSelectedProfileStorage> | undefined;
  try {
    await repository.withLock(async transaction => transaction.replace(ChatGptCredentialRecordSchema.parse({ schemaVersion: 1, revision: 1,
      hostId: `urn:uuid:${randomUUID()}`, clientId: "oaiapp_synthetic", registration: { subject: "synthetic", name: "Synthetic Operator", email: "synthetic@fixture-mail.example.org" },
      session: { accessToken: "synthetic-access", refreshToken: null, idToken: "synthetic-id", expiresAt: "2026-10-21T13:00:00.000Z",
        earliestRefreshAt: null, scopes: ["offline_access", "resource.invoke", "chatgpt.tokens.use.direct"], usePlan: true, usage: "available" },
    }), null));
    const input = { machineAdmission: f.machine, admission: f.admission, credentials, hostFacts, clock };
    context = composeSelectedProfileStorage(input);
    assert.equal(context.credentials, credentials);
    assert.equal(context.database.getMeta().profileId, f.admission.profileBinding.profileId);
    assert.equal(context.settings.read().runtimeStatus.state, "current");
    assert.deepEqual(readProfileIdentity(context.protectedSecrets), {
      profileId: f.admission.profileBinding.profileId, sessionEpoch: f.machine.readProfileRegistry().sessionGeneration,
      displayName: "Fixture Example", initials: "FE",
    });
    const credentialBytes = credentialSnapshot(join(f.stateRoot, "credentials", "chatgpt-account.json"));
    const account = await context.accountAuthority.readAuthority();
    assert.deepEqual(credentialSnapshot(join(f.stateRoot, "credentials", "chatgpt-account.json")), credentialBytes);
    assert.equal(account.availability, "available");
    assert.equal(account.revision, 1);
    assert.equal(context.accountAuthority.revalidateAuthority(account), true);
    assert.equal(context.accountAuthority.revalidateAuthority({ ...account }), false);
    assert.throws(() => composeSelectedProfileStorage({ ...input, credentials: { ...credentials } }));
    const retainedSettings = context.settings, retainedSecrets = context.protectedSecrets, retainedAccount = context.accountAuthority;
    createProfileRegistry(f.machine).advanceSession(null);
    assert.throws(() => context?.assertCurrent());
    assert.throws(() => retainedSettings.read());
    assert.throws(() => retainedSecrets.read());
    await assert.rejects(retainedAccount.readAuthority());
    assert.equal(context.database.getMeta().profileId, f.admission.profileBinding.profileId);
    assert.equal(transport.mock.calls.length, 0);
  } finally {
    if (context !== undefined) { await context.account.close(); context.database.close(); }
    transport.mockRestore();
    await f.close();
  }
});

it("issues a genuine tuple through real profile composition, refuses open-context relogin, and awaits synthetic logout scheduling", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "profile-runtime-composed-")));
  const lifetime = await runtimeLifetimeLock();
  const machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime), clock = manualClock(new Date("2026-10-21T12:00:00.000Z"));
  const transport = vi.spyOn(globalThis, "fetch").mockImplementation(() => { throw new Error("composed profile proof forbids transport"); });
  const processLockRoot = join(workspace, rebuildRuntimeIsolation.processLockRoot);
  mkdirSync(processLockRoot, { recursive: true, mode: 0o700 });
  const fields = { firstName: "Synthetic", lastName: "Middle Operator", email: "profile@ucsd.edu", password: "synthetic-profile-password", createdAt: clock.now().toISOString() };
  const runtime = composeProfileRuntime({ onboardingDuo: syntheticOnboardingDuo(), admission: machine, clock, hostFacts: { primaryDisplay: null } });
  try {

    const active = await finishProfileOnboarding(runtime.storage.session, runtime.storage.session.signUp(withFixtureUcpath(fields))); assert.equal(active.state, "active");
    if (active.state !== "active") throw new Error("synthetic signup refused");
    const seed = machine.profiles.admitProfile(active.profileId);
    const credentialPath = join(seed.stateRoot, "credentials", "chatgpt-account.json");
    try {
      await createChatGptCredentialRepository({ admission: seed, stateRoot: seed.stateRoot }).withLock(async transaction => transaction.replace(ChatGptCredentialRecordSchema.parse({
        schemaVersion: 1, revision: 1, hostId: `urn:uuid:${randomUUID()}`, clientId: "oaiapp_synthetic",
        registration: { subject: "synthetic", name: "Synthetic Operator", email: "account@example.net" },
        session: { accessToken: "synthetic-access", refreshToken: null, idToken: "synthetic-id", expiresAt: "2026-10-21T13:00:00.000Z",
          earliestRefreshAt: null, scopes: ["offline_access", "resource.invoke", "chatgpt.tokens.use.direct"], usePlan: true, usage: "available" },
      }), null));
    } finally { seed.release(); }
    const credentialBytes = credentialSnapshot(credentialPath);
    const captured = await runtime.storage.session.readCurrentAuthority(active.token);
    assert.deepEqual(credentialSnapshot(credentialPath), credentialBytes); assert.equal(captured.state, "available");
    if (captured.state !== "available") throw new Error("composed authority unavailable");
    assert.equal(captured.snapshot.accountRevision, 1);
    const context = runtime.storage.selectedContext(active.token);
    assert.deepEqual(readProfileIdentity(context.protectedSecrets), {
      profileId: active.profileId, sessionEpoch: active.epoch, displayName: "Synthetic Middle Operator", initials: "SMO",
    });
    runtime.activity.beginSupervisorConstruction(active.token);
    runtime.activity.bindSupervisor(active.token, { snapshot: () => [], stopAll: async () => [] });
    const epoch = machine.readProfileRegistry().sessionGeneration;
    const relogin = runtime.storage.session.signIn({ email: fields.email, password: fields.password, at: clock.now().toISOString() });
    assert.equal(relogin.state, "refused");
    assert.equal(machine.readProfileRegistry().sessionGeneration, epoch);
    context.admission.assertLive();
    assert.equal((await runtime.storage.session.revalidateAuthority(active.token, captured.snapshot)).state, "available");
    assert.equal((await runtime.storage.session.revalidateAuthority(active.token, { ...captured.snapshot })).state, "refused");
    assert.equal(context.database.getMeta().profileId, active.profileId);
    await runtime.logout.drainForLogout(active.token);
    const logout = runtime.storage.session.logOut(active.token, { at: clock.now().toISOString() });
    assert.equal(logout.state, "cancelling");
    const operation = runtime.storage.session.logoutOperations()[0]; assert.ok(operation);
    assert.equal((await runtime.storage.session.readCurrentAuthority(active.token)).state, "refused");
    assert.throws(() => context.protectedSecrets.read());
    await runtime.logout.awaitClosurePreparation(active.profileId);
    assert.throws(() => context.database.getMeta(), /closed/u);
    assert.equal(runtime.storage.session.resumeLogout(operation.operationId).state, "signed-out");
    assert.throws(() => context.database.getMeta(), /closed/u);
    assert.throws(() => context.admission.assertLive());
    const next = runtime.storage.session.signIn({ email: fields.email, password: fields.password, at: clock.now().toISOString() });
    assert.equal(next.state, "active");
    if (next.state === "active") assert.ok(next.epoch > epoch);
    const readback = machine.profiles.admitProfile(active.profileId);
    try {
      const record = createChatGptCredentialRepository({ admission: readback, stateRoot: readback.stateRoot }).read();
      assert.equal(record?.registration, null); assert.equal(record?.session, null);
    } finally { readback.release(); }
    assert.equal(transport.mock.calls.length, 0);
  } finally { await runtime.logout.close(); machine.release(); transport.mockRestore(); rmSync(workspace, { recursive: true, force: true }); }
});

for (const dimension of ["account", "settings"] as const) it(`revalidates real composed ${dimension} dimensions${dimension === "settings" ? " and protected changes across an actual account await" : " with local attempt and expiry transitions"}`, async () => {
  const f = await createBoundProfileFixture(), clock = manualClock(new Date("2026-10-21T12:00:00.000Z"));
  const transport = vi.spyOn(globalThis, "fetch").mockImplementation(() => { throw new Error("G4 synthetic composition forbids transport"); });
  const createAccount = accounts.createChatGptAccountService;
  const accountFactory = vi.spyOn(accounts, "createChatGptAccountService").mockImplementation(options => ({ ...createAccount(options) }));
  const runtime = composeProfileRuntime({ admission: f.machine, clock, hostFacts: { primaryDisplay: null } });
  try {
    const active = runtime.storage.session.signIn({ email: "fixture@ucsd.edu", password: "disposable-fixture-password", at: clock.now().toISOString() });
    assert.equal(active.state, "active"); if (active.state !== "active") throw new Error("genuine session required");
    const context = runtime.storage.selectedContext(active.token);
    const repository = createChatGptCredentialRepository({ admission: context.admission, stateRoot: context.admission.stateRoot });
    await repository.withLock(async transaction => transaction.replace(ChatGptCredentialRecordSchema.parse({ schemaVersion: 1, revision: 1,
      hostId: `urn:uuid:${randomUUID()}`, clientId: "oaiapp_synthetic", registration: { subject: "fixture", name: "Synthetic", email: "synthetic@fixture-mail.example.org" },
      session: { accessToken: "synthetic-g4-access", refreshToken: null, idToken: "synthetic-g4-id", expiresAt: "2026-10-21T13:00:00.000Z",
        earliestRefreshAt: null, scopes: ["offline_access", "resource.invoke", "chatgpt.tokens.use.direct"], usePlan: true, usage: "available" },
    }), null));
    const capture = async () => {
      const result = await runtime.storage.session.readCurrentAuthority(active.token);
      assert.equal(result.state, "available"); if (result.state !== "available") throw new Error("real composed tuple required");
      return result.snapshot;
    };
    let prior = await capture();
    const assertFresh = async (changed: readonly string[]) => {
      assert.equal((await runtime.storage.session.revalidateAuthority(active.token, prior)).state, "refused");
      const next = await capture();
      const differences = Object.keys(prior).filter(key => Reflect.get(prior, key) !== Reflect.get(next, key)).sort();
      assert.deepEqual(differences, [...changed].sort());
      assert.equal((await runtime.storage.session.revalidateAuthority(active.token, next)).state, "available");
      prior = next;
    };
    if (dimension === "account") {
    await repository.withLock(async transaction => { const current = transaction.read(); assert.ok(current); transaction.replace({ ...current, revision: current.revision + 1 }, current.revision); });
    await assertFresh(["accountRevision"]);
    const attempt = await context.account.signIn({ usePlan: true });
    assert.equal((await runtime.storage.session.readCurrentAuthority(active.token)).state, "refused");
    await assert.rejects(context.account.signIn({ usePlan: true }), { code: "CHATGPT_AUTH_BUSY" });
    await attempt.cancel();
    await assertFresh(["accountAttemptGeneration"]);
    clock.advanceWall(3_600_001);
    assert.equal((await runtime.storage.session.revalidateAuthority(active.token, prior)).state, "refused");
    assert.equal((await runtime.storage.session.readCurrentAuthority(active.token)).state, "refused");
    } else {
    const applyProtected = () => context.credentials.apply(ProtectedSettingsApplyInputSchema.parse({ commandId: randomUUID(), writeId: randomUUID(),
      commandFingerprint: "a".repeat(64), expectedRevision: context.credentials.read().revision, protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH,
      updatedAt: clock.now().toISOString(), entries: { sharepointOnboardingRosterUrl: { set: "https://example.test/updated-roster" } } }));
    assert.equal(applyProtected().state, "applied");
    await assertFresh(["protectedSettingsRevision"]);
    const applySettings = () => {
      const patch = { "browser.headless": { set: false } };
      return executeSettingsCommand({ authority: context.database, clock, ids: { uuid: randomUUID },
        settings: createSettingsApplicationExecutor(context.resolveSettings, context.credentials) }, {
        family: "settings", type: "apply-settings", commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: "local-operator",
        source: "settings-surface", target: { expectedRevision: context.settings.read().record.revision },
        payload: { settingsSchemaHash: SETTINGS_SCHEMA_HASH, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch } });
    };
    assert.equal(applySettings().state, "applied");
    await assertFresh(["savedSettingsRevision", "savedSettingsFingerprint", "activeSettingsRevision", "activeSettingsFingerprint", "activeConfigFingerprint"]);
    const read = context.account.readAuthority.bind(context.account);
    let release!: () => void, entered!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; }), waiting = new Promise<void>(resolve => { entered = resolve; });
    const spy = vi.spyOn(context.account, "readAuthority").mockImplementation(async admission => { entered(); await barrier; return read(admission); });
    const inFlight = runtime.storage.session.readCurrentAuthority(active.token); await waiting;
    assert.equal(applyProtected().state, "applied"); release();
    assert.equal((await inFlight).state, "refused"); spy.mockRestore();
    assert.equal((await runtime.storage.session.readCurrentAuthority(active.token)).state, "available");
    }
    assert.equal(transport.mock.calls.length, 0);
  } finally { await runtime.logout.close(); accountFactory.mockRestore(); transport.mockRestore(); await f.close(); }
});

it("refuses old tokens and issued captures after a real composition restart before opening ordinary resources", async () => {
  const f = await createBoundProfileFixture(), clock = manualClock(new Date("2026-10-21T12:00:00.000Z"));
  const input = { admission: f.machine, clock, hostFacts: { primaryDisplay: null }, processLockRoot: join(f.workspace, "process-locks") };
  const first = composeProfileRuntime(input);
  let restarted: ReturnType<typeof composeProfileRuntime> | undefined;
  try {
    const active = first.storage.session.signIn({ email: "fixture@ucsd.edu", password: "disposable-fixture-password", at: clock.now().toISOString() });
    assert.equal(active.state, "active"); if (active.state !== "active") throw new Error("genuine session required");
    const retained = first.storage.selectedContext(active.token), epoch = f.machine.readProfileRegistry().sessionGeneration;
    await first.logout.close();
    assert.equal(f.machine.readProfileRegistry().sessionGeneration, epoch);
    restarted = composeProfileRuntime(input);
    assert.throws(() => restarted?.storage.selectedContext(active.token));
    assert.equal((await restarted.storage.session.readCurrentAuthority(active.token)).state, "refused");
    assert.throws(() => retained.protectedSecrets.read());
    assert.throws(() => retained.settings.read());
    await assert.rejects(retained.accountAuthority.readAuthority());
    const next = restarted.storage.session.signIn({ email: "fixture@ucsd.edu", password: "disposable-fixture-password", at: clock.now().toISOString() });
    assert.equal(next.state, "active"); if (next.state !== "active") throw new Error("genuine reauthentication required");
    assert.ok(next.epoch > active.epoch);
    assert.notEqual(restarted.storage.selectedContext(next.token).admission, retained.admission);
    assert.throws(() => retained.database.getMeta(), /closed/u);
  } finally { await first.logout.close(); await restarted?.logout.close(); await f.close(); }
});

it("requires the same actual profile credential owner for canonical offline restore and its observation", async () => {
  const f = await createBoundProfileFixture(), clock = manualClock(new Date("2026-10-21T12:00:00.000Z"));
  copyFileSync("package.json", join(f.workspace, "package.json"));
  const profileId = f.admission.profileBinding.profileId;
  const credentials = boundProfileCredentials(f.admission);
  const context = composeSelectedProfileStorage({ machineAdmission: f.machine, admission: f.admission, credentials, clock, hostFacts: { primaryDisplay: null } });
  try {
    const report = await new AuthorityBackupService(f.admission, context.database.backup, { directory: join(f.stateRoot, "backups", "authority") }, clock)
      .request({ trigger: "schema-migration", requiredGeneration: context.database.getMeta().authorityGeneration });
    const manifest = report.manifests.at(-1); assert.ok(manifest);
    await context.account.close(); context.database.close();
    const options = { authorityPath: f.path, suspectDirectory: join(f.stateRoot, "backups", "suspects"), busyTimeoutMs: 250,
      processLockRoot: join(f.workspace, rebuildRuntimeIsolation.processLockRoot) };
    const create = (store?: import("../../../../src/models/config/credential-store.js").CredentialStore) =>
      new OfflineAuthorityRestoreService(profileBrowserClosure, f.admission, options, async () => {}, clock, undefined, store);
    assert.throws(() => create(), /profile-restore-credential-owner-required/u);
    const foreign = await createBoundProfileFixture();
    try { assert.throws(() => create(boundProfileCredentials(foreign.admission))); } finally { await foreign.close(); }
    const before = f.machine.readProfileRegistry(), recordBefore = credentials.read();
    const credentialPath = join(f.stateRoot, "credentials", "protected.json"), bytesBefore = credentialSnapshot(credentialPath);
    const restored = await create(credentials).restoreNewest(f.admission.machine.acquireOfflineMaintenance());
    assert.equal(restored.state, "restored");
    assert.equal(f.machine.readProfileRegistry().activeProfileId, before.activeProfileId);
    assert.equal(f.machine.readProfileRegistry().activeProfileId, profileId);
    assert.equal(f.machine.readProfileRegistry().sessionGeneration, before.sessionGeneration + 1);
    assert.throws(() => credentials.read());
    const fresh = f.machine.profiles.admitProfile(profileId);
    try {
      assert.doesNotThrow(() => fresh.checks.assertCredentialRead());
      const store = createCredentialStore({ admission: fresh, stateRoot: fresh.stateRoot,
        });
      assert.deepEqual(store.read(), recordBefore);
      assert.equal(store.read().entries.ucpathPassword?.value, "disposable-fixture-password");
      assert.deepEqual(credentialSnapshot(credentialPath), bytesBefore);
    } finally { fresh.release(); }
  } finally { await context.account.close(); context.database.close(); await f.close(); }
});

it("admits only the exact held stopped projection capability before opening staged authority", async () => {
  const f = await createBoundProfileFixture(), clock = manualClock(new Date("2026-10-21T12:00:00.000Z"));
  const context = composeSelectedProfileStorage({ machineAdmission: f.machine, admission: f.admission,
    credentials: boundProfileCredentials(f.admission), clock, hostFacts: { primaryDisplay: null } });
  await context.account.close(); context.database.close();
  const stagedPath = join(f.stateRoot, `.restore-${randomUUID()}.sqlite.tmp`);
  copyFileSync(f.path, stagedPath);
  const restore = f.admission.machine.acquireOfflineMaintenance();
  let capability: ReturnType<typeof f.admission.stopped.stoppedRestoreProjection> | undefined;
  try {
    const before = readFileSync(stagedPath);
    const options = { path: stagedPath, busyTimeoutMs: 250, migrationOwner: "projection-capability-test" };
    assert.throws(() => AuthorityDatabase.stopped.openStoppedRestoreProjection({ admission: f.admission, input: options, clock }));
    const inspection = f.admission.stopped.stoppedStagedAuthority(stagedPath);
    try { assert.throws(() => AuthorityDatabase.stopped.openStoppedRestoreProjection({ admission: inspection, input: options, clock })); }
    finally { inspection.release(); }
    assert.throws(() => f.admission.stopped.stoppedRestoreProjection(stagedPath, { ...restore }));
    assert.throws(() => f.admission.stopped.stoppedRestoreProjection(join(f.stateRoot, `.restore-${randomUUID()}.sqlite.tmp`), restore));
    capability = f.admission.stopped.stoppedRestoreProjection(stagedPath, restore);
    assert.throws(() => AuthorityDatabase.stopped.openStoppedRestoreProjection({ admission: capability!, input: { ...options, path: f.path }, clock }));
    assert.equal(readFileSync(stagedPath).equals(before), true);
    const database = AuthorityDatabase.stopped.openStoppedRestoreProjection({ admission: capability, input: options, clock });
    assert.equal(database.getMeta().profileId, f.admission.profileBinding.profileId); database.close();
    restore.release();
    assert.throws(() => AuthorityDatabase.stopped.openStoppedRestoreProjection({ admission: capability!, input: options, clock }));
  } finally { capability?.release(); restore.release(); await f.close(); }
});

for (const failure of ["busy", "unproved"] as const) it(`retains logout credentials and allocates no erasure identity after ${failure} native closure`, async () => {
  await runLogoutSettlementCase(failure === "busy" ? "browser-busy" : "browser-unproved");
});
