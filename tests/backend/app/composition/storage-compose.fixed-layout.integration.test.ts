import { deletionCases, logoutCases, changeLayoutLogout, checkPublication, refuseUnsyncedJournal, seedLayoutLogout, movePrefixes, seedMovePrefix, seedBystander } from "./storage-compose.layout-restart.js";
import { once } from "node:events";
import { assertPendingLayoutLockOwner, checkSettledWitnessLock } from "./storage-compose.layout-witness.js";
import { startOwnedChild } from "../../../support/helpers/owned-child.js";
import { collideActivation, checkCompletedRestart, damageMovingPlan, damageActivatedLayout, damageLayoutPeer, assertInterruptedLayout,
  legacyLayoutFiles, seedLayoutPredecessor, corruptPrestate, seedInterruptedPin, seedCompletePrefix } from "../../../support/fixtures/storage/fixed-layout-predecessor.js";
import { testProcessImport } from "../../../support/compiled-process.js";
import { credentialKeychainTestEnvironment } from "../../../support/helpers/credential-keychain-fake.js";
import { createProfileRegistry } from "../../../../src/backend/profiles/registry.js";
import { requireStoreWitness } from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import { stoppedProfileOwnsCredentialCommand } from "../../../../src/backend/storage/configuration/protected-settings-upgrade.js";
import { removeSchema16PersonPreferences } from "../../../support/fixtures/storage/person-preferences-predecessor.js";
import { PREFERENCES_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { restoreSchema18WorkbookReferenceFixture, removeEmptySchema18WorkbookCatalog, removeEmptySchema17OcrReview, removeSchema15RunPause, removeEmptyExclusiveSessionLeaseFixture } from "../../../support/fixtures/storage/historical-run-schema.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/migrations.js";
import { restoreEmptyPreMasterWorkbookFixture } from '../../../support/helpers/workbooks/pre-master-schema.js';
import { restorePreReadingArtifactRetention } from "../../../support/fixtures/storage/pre-reading-artifact-retention.js";
import { DatabaseSync } from "node:sqlite";
import { inspectOpenDatabase } from "../../../../src/backend/storage/sqlite/backup-inspection.js";
import { StoppedAuthorityBackupManifestSchema } from "../../../../src/backend/storage/sqlite/recovery-contracts.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,renameSync,rmSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it,vi } from "vitest";
import { z } from "zod";
import { composeProfileRuntime } from "../../../../src/backend/app/composition/profile-runtime.js";
import { prepareApplicationDataWorkspace, upgradeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { readSettings } from "../../../../src/backend/runtime/settings/settings-runtime.js";
import { SignUpOperationSchema } from "../../../../src/models/profiles/profile.js";
import { seedRegisteredSignupBrowser } from "../../../support/helpers/browser/browser-roots.js";
import { createBrowserRoots } from "../../../../src/backend/storage/browser-roots.js";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { assertFixedLayoutConfiguring, fixedLayoutEntries,fixedLayoutOutputPaths,readFixedLayoutIntent } from "../../../../src/backend/storage/maintenance/fixed-layout.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthorityBackupService, backupLogPaths } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { createCredentialStore } from "../../../../src/backend/storage/configuration/credential-store.js";
import { SETTINGS_SCHEMA_HASH,derivePersistedSettingsFingerprint,deriveRawSettingsPatchFingerprint } from "../../../../src/models/config/settings.js";
import { SettingsCommandRequestSchema,deriveSettingsCommandFingerprint } from "../../../../src/rules/commands/commands.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { BOUND_FIXTURE_SIGN_IN, boundProfileCredentials, createBoundProfileFixture, prepareUnenrolledPredecessor,
  readAuthenticatedCredentialFixture, syntheticOnboardingDuo } from "../../../support/helpers/admission-fixture.js";
import { assertRuntimeLifetimeHeld } from "../../../support/helpers/backend/runtime-lifetime.js";

const hostFacts = { primaryDisplay: null };
function restorePredecessorSchema(path: string, sourceVersion: number) {
  const native = new DatabaseSync(path);
  try {
    native.exec("BEGIN EXCLUSIVE");
    restoreSchema18WorkbookReferenceFixture(native);
    removeEmptySchema18WorkbookCatalog(native);
    removeEmptySchema17OcrReview(native);
    if (sourceVersion < 16) removeSchema16PersonPreferences(native);
    if (sourceVersion < 15) removeSchema15RunPause(native);
    if (sourceVersion < 14) removeEmptyExclusiveSessionLeaseFixture(native);
    if (sourceVersion < 13) restoreEmptyPreMasterWorkbookFixture(native);
    if (sourceVersion < 12) restorePreReadingArtifactRetention(native);
    native.prepare("UPDATE database_states SET schema_version=? WHERE id=1").run(sourceVersion);
    native.exec(`PRAGMA user_version=${sourceVersion}; COMMIT`);
    assert.equal(inspectOpenDatabase(native, sourceVersion).schemaVersion, sourceVersion);
  } finally { native.close(); }
}

async function predecessor(explicitBrowserRoot = false, sourceVersion: 10 | 11 | 12 | 13 | 14 | 15 | 16 | typeof CURRENT_AUTHORITY_SCHEMA_VERSION = CURRENT_AUTHORITY_SCHEMA_VERSION, mixed = false) {
  const profile = await createBoundProfileFixture();
  const database = AuthorityDatabase.open(profile.admission, { path: profile.path, busyTimeoutMs: 250, migrationOwner: "fixed-layout-fixture" },
    { clock: systemClock, credentials: boundProfileCredentials(profile.admission) });
  const resolve = (settings: unknown) => resolveConfigWithProvenance(settings, hostFacts, systemClock, { stateRoot: profile.stateRoot, artifactRoot: profile.admission.artifactRoot });
  const now = systemClock.now().toISOString();
  try {
    const commandId = randomUUID(), auditId = randomUUID();
    database.withAuthorityTransaction(repositories => {
      const initial = resolve({});
      repositories.runtimeConfig.initialize({ ...PREFERENCES_SNAPSHOT, configSnapshotId: randomUUID(), revision: 1, fingerprint: initial.fingerprint,
        config: initial.config, provenance: initial.provenance, capturedAt: now, capturedBy: LOCAL_OPERATOR_ACTOR_ID });
      const settings = { actor: { label: "Retained layout operator" }, paths: { reportsDir: join(profile.workspace, "chosen-reports"),
        ...(explicitBrowserRoot ? { browserProfileRoot: join(profile.stateRoot, "browsers") } : {}) } };
      const patch = { "actor.label": { set: settings.actor.label }, "paths.reportsDir": { set: settings.paths.reportsDir },
        ...(explicitBrowserRoot ? { "paths.browserProfileRoot": { set: settings.paths.browserProfileRoot } } : {}) };
      const request = SettingsCommandRequestSchema.parse({ commandId, family: "settings", type: "apply-settings", source: "settings-surface",
        requestedAt: now, requestedBy: LOCAL_OPERATOR_ACTOR_ID, target: { expectedRevision: 1 },
        payload: { settingsSchemaHash: SETTINGS_SCHEMA_HASH, patchFingerprint: deriveRawSettingsPatchFingerprint(patch), patch } });
      const resolved = resolve(settings), configSnapshotId = randomUUID(), settingsFingerprint = derivePersistedSettingsFingerprint(settings);
      const target = { family: "settings", revision: 2 };
      repositories.commands.insert(request);
      repositories.configSnapshots.insert({ ...PREFERENCES_SNAPSHOT, configSnapshotId, revision: 2, fingerprint: resolved.fingerprint, config: resolved.config,
        provenance: resolved.provenance, capturedAt: now, capturedBy: LOCAL_OPERATOR_ACTOR_ID });
      repositories.runtimeConfig.activate({ settingsRevision: 2, settingsFingerprint, configSnapshotId, configFingerprint: resolved.fingerprint, activatedAt: now });
      repositories.commandAudits.insert({ auditId, request, completedAt: now, result: { state: "applied", commandId: request.commandId,
        affectedTargets: [target], settingsRevision: 2, settingsFingerprint, restartRequired: false },
        versionChanges: [{ target, before: 1, after: 2 }], affectedDependencyIds: [] });
      repositories.settingsCurrent.advance({ revision: 2, settings, settingsFingerprint, commandId: request.commandId,
        commandFingerprint: deriveSettingsCommandFingerprint(request), auditId, committedAt: now });
    });
    const binding = profile.admission.profileBinding, active = database.authority.runtimeConfig.get(); assert.ok(active);
    const currentSnapshot = database.authority.configSnapshots.get(active.configSnapshotId); assert.ok(currentSnapshot);
    const protectedCommandId = z.looseObject({ record: z.looseObject({ lastApplied: z.looseObject({ commandId: z.uuid() }) }) })
      .parse(readAuthenticatedCredentialFixture(profile.machine.stateRoot, binding.profileId)).record.lastApplied.commandId;
    assert.throws(() => stoppedProfileOwnsCredentialCommand(profile.admission, "layout", protectedCommandId), /fixed-layout-admission-required/u);
    assert.throws(() => stoppedProfileOwnsCredentialCommand(profile.admission, "startup-recovery", protectedCommandId), /startup-recovery-admission-required/u);
    const before = { binding, commandId, auditId, protectedCommandId, meta: database.getMeta(), registry: profile.machine.readProfileRegistry(),
      snapshots: database.custody.readProfileResourceCustody().configSnapshots,
      settings: readSettings(database.authority), config: currentSnapshot.config };
    database.close();
    mkdirSync(join(profile.stateRoot, "files", "downloads"), { recursive: true, mode: 0o700 });
    writeFileSync(join(profile.stateRoot, "files", "downloads", "preserved.txt"), "ordinary output bytes", { mode: 0o600 });
    const credentials = fixedLayoutEntries(join(profile.stateRoot, "credentials"));
    const keys = fixedLayoutEntries(join(profile.machine.stateRoot, "machine", "credential-keys"));
    if (sourceVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION) prepareUnenrolledPredecessor(profile.machine, binding.profileId);
    if (mixed) createProfileRegistry(profile.machine).advanceSession(null);
    await profile.closeController();
    if (sourceVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION) {
      restorePredecessorSchema(profile.path, sourceVersion);
    }
    return { profile, before, credentials, keys };
  } catch (error) { database.close(); await profile.close(); throw error; }
}

type LayoutFixture = Awaited<ReturnType<typeof predecessor>>;

async function assertStoppedLayoutAccess(f: LayoutFixture, lifetime: RuntimeLifetimeLock, sourceVersion: number) {
  const stopped = RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(f.profile.workspace, lifetime);
  try {
    if (sourceVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION) {
      await assert.rejects(stopped.upgrade.forStoppedProfileLayout({ browserClosure: profileBrowserClosure,
        profileId: f.before.binding.profileId, restore: stopped.machine.maintenanceOperation(), clock: systemClock, hostFacts }),
        /fixed-layout-current-schema-required/u);
    } else {
      const source = await stopped.upgrade.forStoppedProfileLayout({ browserClosure: profileBrowserClosure,
        profileId: f.before.binding.profileId, restore: stopped.machine.maintenanceOperation(), clock: systemClock, hostFacts });
      try {
        assert.throws(() => source.assertWritable(), /profile-stopped-upgrade-runtime-refused/u);
        assert.throws(() => source.upgrade.assertProfileMigration(f.profile.path, CURRENT_AUTHORITY_SCHEMA_VERSION), /fixed-layout-schema-mutation-refused/u);
        assert.throws(() => source.upgrade.assertReadyStoppedProfileUpgradeOwner(stopped), /owner-required/u);
      } finally { source.release(); }
    }
  } finally { stopped.release(); }
}

function assertLayoutReadback(f: LayoutFixture, profile: RuntimeAdmission, database: AuthorityDatabase, sourceVersion: number) {
  assert.equal(database.getMeta().authorityGeneration, f.before.meta.authorityGeneration + 1);
  const directory = join(profile.stateRoot, "backups", "authority");
  const manifests = readdirSync(directory).filter(name => name.endsWith(".manifest.json"))
    .map(name => StoppedAuthorityBackupManifestSchema.parse(JSON.parse(readFileSync(join(directory, name), "utf8"))));
  assert.deepEqual(manifests.map(manifest => manifest.schemaVersion).sort(),
    sourceVersion === CURRENT_AUTHORITY_SCHEMA_VERSION
      ? [CURRENT_AUTHORITY_SCHEMA_VERSION]
      : [sourceVersion, CURRENT_AUTHORITY_SCHEMA_VERSION]);
  for (const manifest of manifests) {
    assert.equal(manifest.installationId, f.before.binding.installationId); assert.equal(manifest.profileId, f.before.binding.profileId);
    assert.equal(manifest.verification.quickCheck, "ok"); assert.equal(manifest.verification.foreignKeyViolations, 0);
  }
  const current = readSettings(database.authority), active = database.authority.runtimeConfig.get(); assert.ok(active);
  assert.equal(current.revision, 3); assert.equal(current.settings.actor?.label, f.before.settings.settings.actor?.label);
  assert.equal(current.settings.paths?.reportsDir, f.before.settings.settings.paths?.reportsDir);
  const outputPaths = fixedLayoutOutputPaths(f.before.settings.settings, f.before.config.paths, f.profile.stateRoot, profile.stateRoot);
  for (const key of ["downloadsDir", "onboardingDocsDir", "i9CheckTrackerPath"] as const) assert.equal(current.settings.paths?.[key], outputPaths[key]);
  const snapshot = database.authority.configSnapshots.get(active.configSnapshotId); assert.ok(snapshot);
  assert.equal(snapshot.config.paths.stateRoot, profile.stateRoot); assert.equal(snapshot.config.paths.browserProfileRoot, join(profile.stateRoot, "browsers"));
  assert.equal(readFileSync(join(snapshot.config.paths.downloadsDir, "preserved.txt"), "utf8"), "ordinary output bytes");
  for (const prior of f.before.snapshots) assert.deepEqual(database.authority.configSnapshots.get(prior.configSnapshotId), prior);
}

it.each([[false, CURRENT_AUTHORITY_SCHEMA_VERSION], [true, CURRENT_AUTHORITY_SCHEMA_VERSION], [false, 11], [true, 11], [false, 10], [false, 12], [false, 13], [true, 13], [false, 14], [true, 14], [false, 15], [false, 16]] as const)("converts the stopped default layout, retains identities/settings/key inodes, and keeps one listener (saved browser: %s, schema: %s)", async (explicitBrowser, sourceVersion) => {
  const f = await predecessor(explicitBrowser, sourceVersion), target = realpathSync(mkdtempSync(join(tmpdir(), "relay-fixed-target-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0), port = lifetime.port;
  const activate = AuthorityDatabase.stopped.publishFixedLayoutActivation.bind(AuthorityDatabase);
  const publication = vi.spyOn(AuthorityDatabase.stopped, "publishFixedLayoutActivation").mockImplementation(admission => {
    assert.throws(() => admission.assertWritable(), /fixed-layout-runtime-refused/u);
    assert.throws(() => admission.checks.assertCredentialRead(), /fixed-layout-credential-read-refused/u);
    assert.throws(() => admission.checks.assertArtifactRoot(admission.artifactRoot), /fixed-layout-artifact-mutation-refused/u);
    assert.throws(() => admission.browserRegistry.assertBrowserRegistryCustody(), /fixed-layout-browser-mutation-refused/u);
    assert.equal(stoppedProfileOwnsCredentialCommand(admission, "layout", f.before.protectedCommandId), true);
    assert.equal(stoppedProfileOwnsCredentialCommand(admission, "layout", randomUUID()), false);
    return activate(admission);
  });
  let machine: RuntimeAdmission | undefined, profile: RuntimeAdmission | undefined, database: AuthorityDatabase | undefined;
  try {
    if (explicitBrowser) await assertStoppedLayoutAccess(f, lifetime, sourceVersion);
    const locatorPath = join(f.profile.workspace, ".tracker", "control", "locator.json");
    writeFileSync(locatorPath, JSON.stringify({ schemaVersion: 2, installationId: f.before.binding.installationId, generation: 0, stateRootGeneration: 0, artifactRootGeneration: 0,
      stateRoot: join(f.profile.workspace, ".tracker", "data"), artifactRoot: join(f.profile.workspace, ".tracker", "data", "artifacts") }));
    await prepareApplicationDataWorkspace(f.profile.workspace, target, lifetime, { hostFacts });
    assert.equal(lifetime.port, port); lifetime.assertWorkspace(target);
    await assertRuntimeLifetimeHeld(lifetime);
    assert.equal(readFixedLayoutIntent(target)?.phase, "complete");
    assert.equal(existsSync(join(f.profile.workspace, ".tracker", "control")), false);
    assert.equal(existsSync(join(f.profile.workspace, ".tracker", "data", ".runtime-source-fence.json")), true);
    assert.deepEqual(JSON.parse(readFileSync(join(target, ".tracker", "control", "locator.json"), "utf8")), { schemaVersion: 3, installationId: f.before.binding.installationId, generation: 0 });
    machine = acquireEntrypointAdmission(target, "exclusive", lifetime);
    assert.deepEqual(machine.readProfileRegistry(), f.before.registry);
    assert.deepEqual(fixedLayoutEntries(join(machine.stateRoot, "machine", "credential-keys")), f.keys);
    profile = machine.profiles.admitProfile(f.before.binding.profileId);
    assert.deepEqual(fixedLayoutEntries(join(profile.stateRoot, "credentials")), f.credentials);
    database = AuthorityDatabase.open(profile, { path: join(profile.stateRoot, "state.db"), busyTimeoutMs: 250, migrationOwner: "fixed-layout-readback" },
      { clock: systemClock, credentials: createCredentialStore({ admission: profile, stateRoot: profile.stateRoot }) });
    assertLayoutReadback(f, profile, database, sourceVersion);
    const owner = machine;
    assert.throws(() => RuntimeAdmission.issue.forFixedLayoutProfile(owner, { operationId: randomUUID(), profileId: f.before.binding.profileId }), /claim-unissued/u);
    database.close(); database = undefined; profile.release(); profile = undefined; machine.release(); machine = undefined;
    if (!explicitBrowser && sourceVersion === CURRENT_AUTHORITY_SCHEMA_VERSION) {
      const sourceControl = join(f.profile.workspace, ".tracker", "control");
      mkdirSync(sourceControl, { mode: 0o700 });
      try { await assert.rejects(prepareApplicationDataWorkspace(f.profile.workspace, target, lifetime, { hostFacts }), /fixed-layout-two-installations-present/u); }
      finally { rmSync(sourceControl, { recursive: true }); }
      const journalPath = join(target, ".tracker", "fixed-layout.json"), journal = readFileSync(journalPath);
      rmSync(journalPath);
      try { await assert.rejects(prepareApplicationDataWorkspace(f.profile.workspace, target, lifetime, { hostFacts }), /fixed-layout-two-installations-present/u); }
      finally { writeFileSync(journalPath, journal, { mode: 0o600 }); }
    }
    await prepareApplicationDataWorkspace(f.profile.workspace, target, lifetime, { hostFacts });
    assert.equal(readFixedLayoutIntent(target)?.phase, "complete");
  } finally { publication.mockRestore(); database?.close(); profile?.release(); machine?.release(); await lifetime.close(); await f.profile.close(); rmSync(target, { recursive: true, force: true }); }
});

it.each(["another person", "generation +2", "invalid MAC", "rollback", "unrelated file"] as const)(
  "refuses a changed layout after publishing settings: %s", async change => {
    const f = await predecessor(), target = realpathSync(mkdtempSync(join(tmpdir(), "relay-layout-witness-")));
    const lifetime = await RuntimeLifetimeLock.acquire(0), binding = f.before.binding;
    const control = join(target, ".tracker", "control"), stateRoot = join(target, ".tracker", "data");
    const name = `stopped-store-${binding.profileId}`, witness = join(stateRoot, "machine", name + ".json"), pin = join(control, name + ".pin");
    const activate = AuthorityDatabase.stopped.publishFixedLayoutActivation;
    let changed = false;
    const publish = vi.spyOn(AuthorityDatabase.stopped, "publishFixedLayoutActivation").mockImplementationOnce(admission => {
      const original = [readFileSync(witness), readFileSync(pin)] as const;
      const result = activate(admission);
      const journal = readFixedLayoutIntent(target);
      assert.ok(journal);
      assertFixedLayoutConfiguring(journal);
      damageActivatedLayout(change, legacyLayoutFiles(target, binding.profileId, DatabaseSync), original, binding);
      changed = true;
      return result;
    });
    try {
      await assert.rejects(prepareApplicationDataWorkspace(f.profile.workspace, target, lifetime, { hostFacts }), { message: "fixed-layout-entry-changed" });
      assert.equal(changed, true);
    } finally {
      publish.mockRestore();
      await lifetime.close();
      await f.profile.close();
      rmSync(target, { recursive: true, force: true });
    }
  });

it("resumes configuring at the next startup using the recorded backup and transaction identity", async () => {
  const f = await predecessor(true), target = realpathSync(mkdtempSync(join(tmpdir(), "relay-fixed-replay-")));
  let lifetime = await RuntimeLifetimeLock.acquire(0);
  const publish = vi.spyOn(AuthorityDatabase.stopped, "publishFixedLayoutActivation").mockImplementationOnce(() => { throw new Error("injected-before-layout-sql"); });
  try {
    await assert.rejects(prepareApplicationDataWorkspace(f.profile.workspace, target, lifetime, { hostFacts }), /injected-before-layout-sql/u);
    publish.mockRestore();
    const pending = readFixedLayoutIntent(target); assert.equal(pending?.phase, "configuring"); assert.ok(pending);
    await lifetime.close(); lifetime = await RuntimeLifetimeLock.acquire(0);
    await prepareApplicationDataWorkspace(f.profile.workspace, target, lifetime, { hostFacts });
    const complete = readFixedLayoutIntent(target); assert.ok(complete); assert.equal(complete.phase, "complete");
    assert.deepEqual(complete.profiles, pending.profiles);
    const plan = complete.profiles[0]; assert.ok(plan);
    const backupDirectory = join(target, ".tracker", "data", "profiles", plan.profileId, "backups", "authority");
    assert.deepEqual(readdirSync(backupDirectory).sort(),
      [plan.backupFileName, `${plan.backupFileName}.manifest.json`, ...backupLogPaths(plan.backupFileName)].sort());
  } finally { publish.mockRestore(); await lifetime.close(); await f.profile.close(); rmSync(target, { recursive: true, force: true }); }
});

it("leaves the source untouched when its required backup fails", async () => {
  const f = await predecessor(), target = realpathSync(mkdtempSync(join(tmpdir(), "relay-fixed-refusal-"))), lifetime = await RuntimeLifetimeLock.acquire(0);
  const bytes = readFileSync(f.profile.path), backup = vi.spyOn(AuthorityBackupService.prototype, "request").mockRejectedValueOnce(new Error("injected-layout-backup-failure"));
  try {
    await assert.rejects(prepareApplicationDataWorkspace(f.profile.workspace, target, lifetime, { hostFacts }), /injected-layout-backup-failure/u);
    assert.deepEqual(readFileSync(f.profile.path), bytes);
    assert.equal(readFixedLayoutIntent(target), undefined);
    assert.equal(existsSync(join(target, ".tracker", "data")), false);
    assert.equal(existsSync(join(f.profile.workspace, ".tracker", "control", "locator.json")), true);
  } finally { backup.mockRestore(); await lifetime.close(); await f.profile.close(); rmSync(target, { recursive: true, force: true }); }
});

it("moves an unfinished sign-up with no settings activation, preserving its operation and credentials", async () => {
  const lifetime = await RuntimeLifetimeLock.acquire(0), profile = await createBoundProfileFixture({ pending: "onboarding", lifetime });
  const draft = profile.draft; assert.ok(draft?.state === "onboarding");
  const operationPath = join(profile.machine.stateRoot, "machine", "operations", `${draft.operationId}.json`);
  const operation = SignUpOperationSchema.parse(JSON.parse(readFileSync(operationPath, "utf8")));
  const credentials = fixedLayoutEntries(join(profile.stateRoot, "credentials"));
  const target = realpathSync(mkdtempSync(join(tmpdir(), "fixed-layout-pending-signup-")));
  let machine: RuntimeAdmission | undefined, runtime: ReturnType<typeof composeProfileRuntime> | undefined;
  let observedLayoutOwner = false;
  const openSource = AuthorityDatabase.stopped.openFixedLayoutSource.bind(AuthorityDatabase);
  const layout = vi.spyOn(AuthorityDatabase.stopped, "openFixedLayoutSource").mockImplementation(({ machine: owner, admission, clock }) => {
    assert.equal(admission.browserRegistry.hasCurrentBrowserRegistry(), true);
    const binding = admission.browserRegistry.captureBrowserRegistryContext();
    const row = createBrowserRoots(admission).inventory().roots.find(value => value.owner.kind === "signup" && value.owner.operationId === operation.operationId);
    assert.ok(row); assert.equal(row.profileId, operation.profileId);
    assert.equal(row.launch.state, "closed"); assert.equal(row.native, undefined);
    assert.equal(existsSync(join(binding.machineRoot, row.directory)), true);
    observedLayoutOwner = true;
    return openSource({ machine: owner, admission, clock });
  });
  try {
    seedRegisteredSignupBrowser(profile.machine, operation);
    await profile.closeController();
    restorePredecessorSchema(profile.path, 10);
    const move = vi.spyOn(lifetime, "transferFixedLayout").mockRejectedValueOnce(new Error("before draft move"));
    try { await assert.rejects(prepareApplicationDataWorkspace(profile.workspace, target, lifetime, { hostFacts }), /before draft move/u); }
    finally { move.mockRestore(); }
    seedLayoutPredecessor(target, operation.profileId, DatabaseSync);
    await prepareApplicationDataWorkspace(profile.workspace, target, lifetime, { hostFacts });
    assert.equal(observedLayoutOwner, true);
    await assertPendingLayoutLockOwner(target, operation.profileId, () => prepareApplicationDataWorkspace(profile.workspace, target, lifetime, { hostFacts }));
    await upgradeRegisteredPersonStores(target, lifetime, hostFacts);
    const stateRoot = join(target, ".tracker", "data", "profiles", operation.profileId);
    assert.deepEqual(fixedLayoutEntries(join(stateRoot, "credentials")), credentials);
    const movedOperation = join(target, ".tracker", "data", "machine", "operations", `${operation.operationId}.json`);
    assert.deepEqual(SignUpOperationSchema.parse(JSON.parse(readFileSync(movedOperation, "utf8"))), operation);
    assert.equal(readFixedLayoutIntent(target)?.phase, "complete");
    const database = new DatabaseSync(join(stateRoot, "state.db"), { readOnly: true });
    try { assert.equal(inspectOpenDatabase(database, CURRENT_AUTHORITY_SCHEMA_VERSION).profileId, operation.profileId); } finally { database.close(); }
    machine = acquireEntrypointAdmission(target, "shared", lifetime);
    assert.equal(machine.readProfileRegistry().profiles.some(row => row.profileId === operation.profileId), false);
    runtime = composeProfileRuntime({ admission: machine, clock: systemClock, hostFacts, onboardingDuo: syntheticOnboardingDuo() });
    await runtime.storage.session.recoverOnboarding();
    assert.equal(existsSync(movedOperation), false); assert.equal(existsSync(stateRoot), false);
    assert.ok(operation.firstName !== undefined && operation.lastName !== undefined);
    const resumed = runtime.storage.session.openInstallationPerson({ createWorkspace: true, at: systemClock.now().toISOString() });
    assert.equal(resumed.state, "active");
    assert.notEqual("profileId" in resumed ? resumed.profileId : undefined, operation.profileId);
    await runtime.logout.close();
    runtime = undefined;
    machine.release();
    machine = undefined;
    const settled = layoutEvidence(profile.workspace, target);
    await prepareApplicationDataWorkspace(profile.workspace, target, lifetime, { hostFacts });
    assert.deepEqual(layoutEvidence(profile.workspace, target), settled);
  } finally { layout.mockRestore(); await runtime?.logout.close(); machine?.release(); await profile.close(); await lifetime.close(); rmSync(target, { recursive: true, force: true }); }
});
it.each(["moving", "configuring", "settled", "complete stage", "durable complete", "pin inode", "stale lock", "extra stage", "bad fences",
  "before commit", "after commit", "close", "reader disposal", "dual disposal", "witness disposal", "lost lock", "WAL failure", "rollback pending", "committed pending", "published pending", "old marker", "new marker", "new witness"] as const)(
  "resumes only proved stopped predecessor layout prefixes across lifetimes (%s)", async point => {
    const f = await predecessor(true), target = realpathSync(mkdtempSync(join(tmpdir(), "relay-layout-legacy-")));
    const { workspace } = f.profile, binding = f.before.binding;
    let lifetime = await RuntimeLifetimeLock.acquire(0);
    const start = () => prepareApplicationDataWorkspace(workspace, target, lifetime, { hostFacts });
    const restart = async () => {
      await lifetime.close();
      lifetime = await RuntimeLifetimeLock.acquire(0);
      return start();
    };
    const move = vi.spyOn(RuntimeLifetimeLock.prototype, "transferFixedLayout").mockRejectedValueOnce(new Error("before move"));
    const activate = AuthorityDatabase.stopped.publishFixedLayoutActivation;
    const publish = vi.spyOn(AuthorityDatabase.stopped, "publishFixedLayoutActivation");
    try {
      await assert.rejects(start(), /before move/u);
      move.mockRestore();
      const before = seedLayoutPredecessor(target, binding.profileId, DatabaseSync);
      const resume = async () => {
        if (point === "moving") return true;
        publish.mockImplementationOnce(() => { throw new Error("before settings"); });
        await assert.rejects(restart(), /before settings/u);
        const files = legacyLayoutFiles(target, binding.profileId, DatabaseSync);
        const original = readFileSync(files.witness);
        if (["close", "reader disposal", "dual disposal", "witness disposal", "before commit", "after commit", "lost lock", "WAL failure"].includes(point)) {
          await lifetime.close();
          const prior = layoutEvidence(workspace, target);
          await interruptLayout(point, workspace, target, files);
          const interrupted = layoutEvidence(workspace, target);
          if (point === "witness disposal") {
            assert.equal(existsSync(files.lock), true);
            const lock = "control/stopped-store-" + binding.profileId + ".lock";
            assert.deepEqual(interrupted.map(tree => tree.filter(row => row.path !== lock)), prior);
          } else if (point.endsWith("disposal") || point === "close") assert.deepEqual(interrupted, prior);
          else {
            await assert.rejects(restart());
            assert.deepEqual(layoutEvidence(workspace, target), interrupted);
          }
          assert.equal(readFixedLayoutIntent(target)?.phase, "configuring");
          assert.deepEqual(readFileSync(files.witness), original);
          return false;
        }
        corruptPrestate(point, target, files, before);
        if (["pin inode", "stale lock", "extra stage", "bad fences", "rollback pending"].includes(point)) {
          const prior = layoutEvidence(workspace, target);
          const pin = readFileSync(files.pin);
          await assert.rejects(restart());
          assert.deepEqual(layoutEvidence(workspace, target), prior);
          await assertRuntimeLifetimeHeld(lifetime);
          assert.deepEqual(readFileSync(files.pin), pin);
          assert.deepEqual(readFileSync(files.witness), original);
          assert.equal(publish.mock.calls.length, 1);
          return false;
        }
        if (point !== "configuring") {
          publish.mockImplementationOnce(admission => {
            activate(admission);
            throw new Error("after settings");
          });
          await assert.rejects(restart(), /after settings/u);
          const after = requireStoreWitness({ ...files, binding }, files.path);
          assert.equal(after.version, 1);
          assert.equal(after.epoch, before.epoch);
          assert.equal(after.generation, before.generation + 1);
          assert.notEqual(after.publication, before.publication);
          if (seedInterruptedPin(point, files, { before, after, original })) {
            const prior = layoutEvidence(workspace, target);
            await assert.rejects(restart());
            assert.deepEqual(layoutEvidence(workspace, target), prior);
            await assertRuntimeLifetimeHeld(lifetime);
            assert.equal(readFixedLayoutIntent(target)?.phase, "configuring");
            return false;
          }
          seedCompletePrefix(target, point, files, after);
        }
        return true;
      };
      if (!await resume()) return;
      await restart();
      const files = legacyLayoutFiles(target, binding.profileId, DatabaseSync);
      assert.equal(readFixedLayoutIntent(target)?.phase, "complete");
      const current = requireStoreWitness({ ...files, binding }, files.path);
      assert.equal(current.version, 2);
      assert.equal(current.epoch, before.epoch);
      assert.equal(current.generation, before.generation + 1);
      await restart();
      assert.deepEqual(requireStoreWitness({ ...files, binding }, files.path), current);
    } finally {
      move.mockRestore();
      publish.mockRestore();
      await lifetime.close();
      await f.profile.close();
      rmSync(target, { recursive: true, force: true });
    }
  });

function layoutEvidence(workspace: string, target: string) {
  return [workspace, target].map(root => fixedLayoutEntries(join(root, ".tracker")));
}
const later = [...deletionCases, "later registry", "later session", "later operation", "later removal", "later continuity", "later conflict"];
const refusedComplete = ["wrong snapshot", "complete logout", "complete bystander", "complete new peer", "complete backup"];
it.each([...logoutCases, ...movePrefixes, ...later, ...refusedComplete, "resync moving", "resync configuring", "configuring logout", "committed first", "two legacy", "mixed complete", "missing database", "unusable database", "restore interrupted", "restore lock interrupted", "prior lock", "pending lock", "settled lock", "unknown pin",
  "normal pending", "altered enrollment", "missing enrollment", "stale v2", "old enrollment", "sync fault", "omitted plan", "moving duplicate", "moving fingerprint", "moving provenance", "moving logout", "moving snapshot", "moving command", "moving audit", "moving foreign", "moving invalid",
  "late journal", "snapshot collision", "command collision", "protected collision", "audit collision", "changed backup", "changed last image", "substituted stage"] as const)(
  "proves every layout member before resuming mixed witnesses (%s)", async point => {
    const f = await predecessor(true, CURRENT_AUTHORITY_SCHEMA_VERSION, true), workspace = f.profile.workspace;
    const other = await createBoundProfileFixture({ workspace, email: `second-${BOUND_FIXTURE_SIGN_IN.email}` });
    await other.closeController();
    const target = realpathSync(mkdtempSync(join(tmpdir(), "relay-layout-mixed-")));
    let lifetime = await RuntimeLifetimeLock.acquire(0);
    const start = () => prepareApplicationDataWorkspace(workspace, target, lifetime, { hostFacts });
    const move = vi.spyOn(RuntimeLifetimeLock.prototype, "transferFixedLayout").mockRejectedValueOnce(new Error("before move"));
    const activate = AuthorityDatabase.stopped.publishFixedLayoutActivation;
    const publish = vi.spyOn(AuthorityDatabase.stopped, "publishFixedLayoutActivation");
    try {
      await assert.rejects(start(), /before move/u);
      move.mockRestore();
      const journal = readFixedLayoutIntent(target);
      assert.ok(journal);
      assert.equal(journal.profiles.length, 2);
      const [first, last] = journal.profiles;
      assert.ok(first && last);
      seedLayoutPredecessor(target, first.profileId, DatabaseSync);
      if (point === "two legacy" || point === "wrong snapshot") seedLayoutPredecessor(target, last.profileId, DatabaseSync);
      const path = join(target, ".tracker", "fixed-layout.json");
      const staleLogout = seedLayoutLogout(target, point, lifetime);
      const moving = readFixedLayoutIntent(target);
      assert.ok(moving);
      const invalidMove = damageMovingPlan(point, target, f.before);
      await lifetime.close();
      lifetime = await RuntimeLifetimeLock.acquire(0);
      if (invalidMove || staleLogout) {
        const before = layoutEvidence(workspace, target);
        if (staleLogout) await assert.rejects(start(), staleLogout);
        else await assert.rejects(start());
        assert.deepEqual(layoutEvidence(workspace, target), before);
        assert.equal(publish.mock.calls.length, 0);
        await assertRuntimeLifetimeHeld(lifetime);
        return;
      }
      const renew = async () => {
        await lifetime.close();
        lifetime = await RuntimeLifetimeLock.acquire(0);
      };
      const run = { start, renew, createCredentialStore, evidence: () => layoutEvidence(workspace, target), lifetime: () => lifetime };
      if (movePrefixes.includes(point)) seedMovePrefix(target, point);
      if (point === "resync moving") await refuseUnsyncedJournal(target, run);
      const complete = async () => {
        publish.mockImplementationOnce(activate);
        publish.mockImplementationOnce(admission => {
          activate(admission);
          throw new Error("both committed");
        });
        await assert.rejects(start(), /both committed/u);
        const profiles = point === "wrong snapshot" ? [first, { ...last, snapshot: { ...last.snapshot, configSnapshotId: randomUUID() } }] : moving.profiles;
        writeFileSync(path, JSON.stringify({ ...moving, profiles, phase: "complete" }) + "\n");
        if (point === "complete logout") changeLayoutLogout(target);
        if (point === "complete backup") damageLayoutPeer("changed backup", target, legacyLayoutFiles(target, last.profileId, DatabaseSync));
        if (point === "complete bystander" || point === "complete new peer") seedBystander(target, point);
        await renew();
        const before = layoutEvidence(workspace, target);
        if (point === "sync fault") await refuseUnsyncedJournal(target, run);
        if (refusedComplete.includes(point)) {
          await assert.rejects(start());
          await assertRuntimeLifetimeHeld(lifetime);
          assert.deepEqual(layoutEvidence(workspace, target), before);
        } else {
          await start();
          for (const plan of profiles) {
            const files = legacyLayoutFiles(target, plan.profileId, DatabaseSync);
            const binding = { profileId: plan.profileId, installationId: moving.installationId };
            const current = requireStoreWitness({ ...files, binding }, files.path);
            assert.equal(current.version, 2);
            assert.equal(current.generation, plan.preAuthorityGeneration + 1);
          }
          if (later.includes(point) || logoutCases.includes(point)) await checkPublication(point, target, run);
          else if (point === "settled lock") await checkSettledWitnessLock(target, run);
          else await checkCompletedRestart(point, target, run, DatabaseSync);
        }
        assert.equal(publish.mock.calls.length, 2);
      };
      if ([...logoutCases, ...movePrefixes, ...later, ...refusedComplete, "two legacy", "mixed complete", "missing database", "unusable database", "restore interrupted", "restore lock interrupted", "prior lock", "pending lock", "settled lock", "unknown pin",
        "normal pending", "altered enrollment", "missing enrollment", "stale v2", "old enrollment", "sync fault"].includes(point)) return await complete();
      publish.mockImplementationOnce(admission => {
        if (point === "committed first") activate(admission);
        throw new Error("interrupted mixed activation");
      });
      await assert.rejects(start(), /interrupted mixed activation/u);
      const saved = legacyLayoutFiles(target, first.profileId, DatabaseSync), peer = legacyLayoutFiles(target, last.profileId, DatabaseSync);
      const prior = readFileSync(saved.pin), bystander = readFileSync(peer.pin);
      if (point === "configuring logout") changeLayoutLogout(target);
      damageLayoutPeer(point, target, peer);
      collideActivation(point, target, f.before);
      await renew();
      if (point === "resync configuring") await refuseUnsyncedJournal(target, run);
      if (point.startsWith("resync ")) {
        await start();
        assert.equal(readFixedLayoutIntent(target)?.phase, "complete");
        return;
      }
      const checkResume = async () => {
        if (point === "committed first") {
          const results: string[] = [];
          publish.mockImplementation(admission => {
            const result = activate(admission);
            results.push(result.state);
            return result;
          });
          await start();
          assert.deepEqual(results, ["already-activated", "activated"]);
          for (const plan of journal.profiles) {
            const files = legacyLayoutFiles(target, plan.profileId, DatabaseSync);
            const image = requireStoreWitness({ ...files, binding: { installationId: journal.installationId, profileId: plan.profileId } }, files.path);
            assert.equal(image.version, 2);
            assert.equal(image.generation, plan.preAuthorityGeneration + 1);
          }
        } else {
          const before = layoutEvidence(workspace, target);
          if (point === "late journal") {
            publish.mockImplementationOnce(admission => {
              renameSync(path, join(target, "original-journal"));
              writeFileSync(path, readFileSync(join(target, "original-journal")), { mode: 0o600 });
              return activate(admission);
            });
          }
          await assert.rejects(start());
          assert.equal(publish.mock.calls.length, point === "late journal" ? 2 : 1);
          if (point === "late journal") {
            rmSync(path);
            renameSync(join(target, "original-journal"), path);
          }
          assert.deepEqual(layoutEvidence(workspace, target), before);
          assert.deepEqual(readFileSync(saved.pin), prior);
          assert.deepEqual(readFileSync(peer.pin), bystander);
        }
      };
      await checkResume();
      assert.ok(existsSync(join(workspace, ".tracker", "data", ".runtime-source-fence.json")));
    } finally {
      publish.mockRestore();
      move.mockRestore();
      await lifetime.close();
      await f.profile.close();
      rmSync(target, { recursive: true, force: true });
    }
  });
async function interruptLayout(point: string, workspace: string, target: string, files: ReturnType<typeof legacyLayoutFiles>) {
  const expectedExit = ["before commit", "after commit"].includes(point) ? "SIGKILL" : 0;
  const deadline = AbortSignal.timeout(20_000);
  const owned = await startOwnedChild({
    command: process.execPath, env: credentialKeychainTestEnvironment(process.env), expectedExit,
    args: ["--import", testProcessImport(), join(process.cwd(), "tests/support/processes/fixed-layout-interruption.ts"), point, workspace, target, files.pin],
    readyMs: 20_000, stopMs: 2_000, signal: deadline, ready: async () => {},
  });
  try {
    const [code, signal] = z.tuple([z.number().nullable(), z.string().nullable()]).parse(await once(owned.child, "exit", { signal: deadline }));
    assert.equal(signal ?? code, expectedExit);
  } finally { await owned.stop(); }
  if (expectedExit === 0) return;
  assertInterruptedLayout(point, files);
}
