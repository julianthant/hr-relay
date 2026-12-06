import "../../../support/helpers/credential-keychain-fake.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { acquireInstallation } from "../../../../src/backend/storage/admission/installation.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { createProfileBrowserClosure } from "../../../../src/backend/storage/browser-roots.js";
import * as processClosure from "../../../../src/backend/storage/maintenance/process-closure.js";
import { prepareStoppedBackupClosure } from "../../../../src/backend/storage/maintenance/profile-inventory.js";
import { backupStoppedAuthority, releaseStoppedMachineControlUpgrade } from "../../../../src/backend/storage/maintenance/upgrade.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { inspectNativeAuthority } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { withAuthorityDatabaseReadOnly } from "../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { AUTHORITY_APPLICATION_ID, CURRENT_AUTHORITY_SCHEMA_VERSION, SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { createBoundProfileFixture, withOfflineMaintenance } from "../../../support/helpers/admission-fixture.js";
import { runInheritedRuntimeChild } from "../../../support/helpers/backend/runtime-lifetime.js";
import { createHistoricalIncompleteProfileFixture, convertHistoricalIncompleteProfileFixture } from "../../../support/fixtures/storage/historical-incomplete-profile-fixture.js";
import { writeStoppedProfileControlPredecessor } from "../../../support/fixtures/storage/stopped-profile-control-predecessor.js";
import { readyBoundEight } from "../../../support/helpers/storage/ready-bound-upgrade.js";

const hostFacts = { primaryDisplay: null };
const browserProbe: Parameters<typeof createProfileBrowserClosure>[0] = ({ signal }) => ({
  signal,
  async probe() { assert.fail("a fixture without browser roots must not open a browser"); },
});
const browserClosure = createProfileBrowserClosure(browserProbe);
const exclusiveRequired = "runtime-admission: exclusive offline admission required";
const stoppedMachineRequired = "profile-control-upgrade-machine-membership-unknown";
const stoppedSettingsRequired = "protected-settings-upgrade-stopped-owner-required";
const stoppedUpgradeOwnerRequired = "profile-stopped-upgrade-owner-required";
const startupRecoveryRequired = "startup-recovery-admission-required";
const releasedAdmission = "runtime-admission: missing or released admission";
const offlineRequired = "This offline operation is busy, expired or used. Your data is kept. (offline-maintenance-unissued)";

type Call = readonly [method: string, args: readonly unknown[]];
type AdmissionCallKey = keyof RuntimeAdmission | `checks.${keyof RuntimeAdmission["checks"]}` | `machine.${keyof RuntimeAdmission["machine"]}` | `profiles.${keyof RuntimeAdmission["profiles"]}`;
type Outcome = Readonly<{ message: string }> | readonly [] | readonly [boolean | number | string];

function conversionStatement(binding: { installationId: string; profileId: string }, sourceFingerprint: string,
  backup: { manifestPath: string; sha256: string; authorityGeneration: number }) {
  return {
    recordKey: randomUUID(), upgradeId: sourceFingerprint, phase: "settled",
    fromSchemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION, toSchemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION,
    planDigest: "a".repeat(64),
    evidenceSchemas: { ...binding, id: "retired-input-generation",
      retirements: [{ owner: { kind: "run-input", id: randomUUID() }, workflowId: "separations", sourceSchemaHash: "b".repeat(64), sourceDigest: "c".repeat(64) }] },
    backup, by: LOCAL_OPERATOR_ACTOR_ID, recordedAt: systemClock.now().toISOString(),
  };
}

function ordinaryCalls(stateRoot: string, processLockRoot: string, profileId: string) {
  const path = join(stateRoot, "state.db");
  const statement = conversionStatement({ installationId: randomUUID(), profileId }, "d".repeat(64),
    { manifestPath: "backups/authority/fixture.sqlite.manifest.json", sha256: "e".repeat(64), authorityGeneration: 0 });
  return {
    forStoppedProfileUpgrade: [],
    forStoppedProfileLayout: [null, profileId, null, null, hostFacts],
    forStartupProfileUpgrade: [null, profileId, null, null, hostFacts],
    assertStoppedAuthorityBackup: [path, processLockRoot],
    "checks.isFlatBackup": [],
    "checks.isInstallation": [],
    flatBackupTiming: [],
    assertStoppedProfileUpgrade: [path, processLockRoot],
    assertReadyStoppedProfileUpgradeOwner: [null],
    assertReadyStoppedProfileLayoutOwner: [null],
    preservesUnfinishedProfileState: [],
    stoppedUpgradeLogout: [],
    assertStartupUpgradeLease: [null],
    completeStartupUpgradeLogout: [],
    assertProfileMigration: [path, CURRENT_AUTHORITY_SCHEMA_VERSION],
    assertAuthorityBackupWrite: [join(stateRoot, "backups", "authority")],
    assertAuthorityBackupSource: [path, "a".repeat(64)],
    authorityBackupExpectedSource: [],
    profileMaintenanceSchemaVersion: [],
    assertStoppedProtectedSettingsUpgrade: [],
    qualifyStoppedProtectedSettingsUpgrade: [null],
    assertStoppedProtectedSettingsWrite: [],
    sealStoppedEvidenceSchemaConversion: [null],
    assertEvidenceSchemaConversion: [{ ...statement, evidenceSchemaMac: "f".repeat(64) }],
    "checks.assertCredentialRead": [],
    "profiles.admitStoppedProfile": [profileId, null],
    "profiles.admitStoppedProfileSettingsUpgrade": [profileId, null],
    "profiles.admitStoppedProfileBackup": [profileId, null],
    "profiles.admitStoppedProfileRepair": [profileId, null],
    "profiles.assertStoppedStartupRecoveryDatabase": [path],
    readStoppedControlCredentialInventorySource: [{ profileId }],
    "machine.beginStoppedMachineControlUpgrade": [null],
    forStoppedIncompleteProfileInventory: [profileId],
    upgradeBrowserRoots: [null, null],
    startCleanFlatStore: [null],
    forStoppedFlatBackup: [],
    readIncompleteProfileRegistration: [null],
    reclassifyIncompleteProfileAsDraft: [profileId],
    assertStoppedIncompleteProfileInventory: [],
    "machine.requiresFlatStoreMigration": [],
  } satisfies Partial<Record<AdmissionCallKey, readonly unknown[]>>;
}

type OrdinaryMethod = keyof ReturnType<typeof ordinaryCalls>;

function expectedOrdinaryCalls(mode: "shared" | "exclusive", flat: boolean) {
  const refused = (message: string) => ({ message });
  const shared = mode === "shared";
  const exclusive = refused(exclusiveRequired);
  const exclusiveInstallation = refused("runtime-admission: exclusive installation authority required");
  const boundProfile = refused("profile-bound-authority-required");
  const stopped = refused(stoppedMachineRequired);
  const settings = refused(stoppedSettingsRequired);
  const upgradeOwner = refused(stoppedUpgradeOwnerRequired);
  const offline = refused(offlineRequired);
  const incomplete = refused("profile-incomplete-inventory-purpose-required");
  return {
    forStoppedProfileUpgrade: shared ? exclusive : refused("profile-initialization-authority-required"),
    forStoppedProfileLayout: shared ? exclusiveInstallation : offline,
    forStartupProfileUpgrade: shared ? exclusiveInstallation : offline,
    assertStoppedAuthorityBackup: shared ? exclusive : boundProfile,
    "checks.isFlatBackup": [false],
    "checks.isInstallation": [true],
    flatBackupTiming: refused("flat-backup-authority-required"),
    assertStoppedProfileUpgrade: shared ? exclusive : boundProfile,
    assertReadyStoppedProfileUpgradeOwner: upgradeOwner,
    assertReadyStoppedProfileLayoutOwner: upgradeOwner,
    preservesUnfinishedProfileState: [false],
    stoppedUpgradeLogout: [],
    assertStartupUpgradeLease: refused("profile-startup-upgrade-lease-required"),
    completeStartupUpgradeLogout: [],
    assertProfileMigration: refused("profile-initialization-authority-required"),
    assertAuthorityBackupWrite: [],
    assertAuthorityBackupSource: [],
    authorityBackupExpectedSource: refused("authority-backup-profile-binding-required"),
    profileMaintenanceSchemaVersion: [CURRENT_AUTHORITY_SCHEMA_VERSION],
    assertStoppedProtectedSettingsUpgrade: settings,
    qualifyStoppedProtectedSettingsUpgrade: settings,
    assertStoppedProtectedSettingsWrite: settings,
    sealStoppedEvidenceSchemaConversion: settings,
    assertEvidenceSchemaConversion: boundProfile,
    "checks.assertCredentialRead": [],
    "profiles.admitStoppedProfile": shared ? exclusive : offline,
    "profiles.admitStoppedProfileSettingsUpgrade": shared ? exclusive : offline,
    "profiles.admitStoppedProfileBackup": shared ? exclusive : offline,
    "profiles.admitStoppedProfileRepair": shared ? exclusive : offline,
    "profiles.assertStoppedStartupRecoveryDatabase": refused(startupRecoveryRequired),
    readStoppedControlCredentialInventorySource: refused("stopped-control-inventory-unissued"),
    "machine.beginStoppedMachineControlUpgrade": shared ? exclusive : offline,
    forStoppedIncompleteProfileInventory: shared ? exclusive : stopped,
    upgradeBrowserRoots: shared ? exclusive : stopped,
    startCleanFlatStore: shared ? exclusive : stopped,
    forStoppedFlatBackup: shared ? exclusive : stopped,
    readIncompleteProfileRegistration: incomplete,
    reclassifyIncompleteProfileAsDraft: shared ? exclusive : stopped,
    assertStoppedIncompleteProfileInventory: incomplete,
    "machine.requiresFlatStoreMigration": [flat],
  } satisfies Record<OrdinaryMethod, Outcome>;
}

function plantSchemaSix(path: string) {
  const db = new DatabaseSync(path);
  try {
    for (const migration of SQLITE_MIGRATIONS.filter(row => row.version <= 6)) {
      for (const statement of migration.statements) db.exec(statement);
    }
    db.exec(`PRAGMA application_id=${AUTHORITY_APPLICATION_ID}; PRAGMA user_version=6`);
    const recordedAt = systemClock.now().toISOString();
    db.prepare("INSERT INTO database_states VALUES(1,6,0,?,0,'ready')").run(recordedAt);
    const baseline = { recordKey: randomUUID(), upgradeId: "fresh", phase: "baseline", fromSchemaVersion: 0, toSchemaVersion: 6, by: LOCAL_OPERATOR_ACTOR_ID, recordedAt };
    db.prepare("INSERT INTO database_upgrades VALUES(?,'fresh','baseline',NULL,?,?)").run(baseline.recordKey, JSON.stringify(baseline), recordedAt);
  } finally { db.close(); }
  chmodSync(path, 0o600);
}

function adoptFlatStore(workspace: string, lifetime: RuntimeLifetimeLock) {
  const root = join(workspace, rebuildRuntimeIsolation.stateRoot), path = join(root, "state.db");
  mkdirSync(join(root, "artifacts"), { recursive: true, mode: 0o700 });
  mkdirSync(join(workspace, rebuildRuntimeIsolation.processLockRoot), { recursive: true, mode: 0o700 });
  plantSchemaSix(path);
  return RuntimeAdmission.acquireInitial(workspace, lifetime, (pair, inspection) => {
    const observed = withAuthorityDatabaseReadOnly(inspection, path, db => inspectNativeAuthority(db, 6));
    return { kind: "verified-existing", pair, authorityGeneration: observed.authorityGeneration, databaseIdentity: observed.authorityContentFingerprint };
  }, () => assert.fail("existing fixture must be adopted"));
}

async function observeCalls(admission: RuntimeAdmission, calls: readonly Call[]) {
  const result: Record<string, unknown> = {};
  for (const [method, args] of calls) {
    const [facet, member] = method.includes(".") ? method.split(".") : [undefined, method];
    const owner: unknown = facet === undefined ? admission : Reflect.get(admission, facet);
    const invoke: unknown = typeof owner === "object" && owner !== null && member !== undefined ? Reflect.get(owner, member) : undefined;
    if (typeof invoke !== "function") throw new Error(`Missing admission method ${method}`);
    try {
      const value: unknown = await Reflect.apply(invoke, owner, args);
      result[method] = value === undefined ? [] : [value];
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      result[method] = { message: error.message };
    }
  }
  return result;
}

async function workerCalls(workspace: string, lifetime: RuntimeLifetimeLock, calls: readonly Call[]) {
  const source = (name: string) => JSON.stringify(new URL(`../../../../src/backend/storage/admission/${name}.ts`, import.meta.url).href);
  const { status, signal, stdout, stderr } = await runInheritedRuntimeChild(lifetime, `
    import { RuntimeAdmission } from ${source("admission")};
    import { WorkerRuntimeLifetimeLock } from ${source("lifetime-lock")};
    const lifetime = await WorkerRuntimeLifetimeLock.receive(Number(process.argv[1]), () => process.exit(1));
    const admission = RuntimeAdmission.acquireWorker(process.argv[2], lifetime);
    const observeCalls = ${observeCalls.toString()};
    try {
      const result = await observeCalls(admission, JSON.parse(process.argv[3]));
      admission.release();
      process.stdout.write(JSON.stringify(result), () => process.exit(0));
    } catch (error) { admission.release(); throw error; }
  `, [workspace, JSON.stringify(calls)], { timeout: 10_000 });
  assert.deepEqual([status, signal], [0, null], stderr);
  const result: unknown = JSON.parse(stdout);
  return result;
}

it.each(["dashboard", "worker", "machine", "initial", "read-lane"] as const)("pins the stopped-maintenance interface for %s admission", async scope => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "stopped-scope-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  let admission: RuntimeAdmission | undefined;
  try {
    const root = join(workspace, rebuildRuntimeIsolation.stateRoot), profileId = randomUUID();
    const processLockRoot = join(workspace, rebuildRuntimeIsolation.processLockRoot);
    const calls = Object.entries(ordinaryCalls(root, processLockRoot, profileId));
    if (scope === "worker") {
      RuntimeAdmission.acquireMachine(workspace, "exclusive", lifetime).release();
      assert.deepEqual(await workerCalls(workspace, lifetime, calls), expectedOrdinaryCalls("shared", false));
    } else if (scope === "read-lane") {
      admission = RuntimeAdmission.forReadLane({ stateRoot: root, path: join(root, "state.db"), binding: { installationId: randomUUID(), profileId }, assertSource: () => {}, checkpoint: false });
      const lane = admission;
      for (const [method, args] of calls) {
        const [facet, member] = method.includes(".") ? method.split(".") : [undefined, method];
        const owner: unknown = facet === undefined ? lane : Reflect.get(lane, facet);
        assert.ok(typeof owner === "object" && owner !== null && member !== undefined, method);
        const invoke: unknown = Reflect.get(owner, member);
        assert.ok(typeof invoke === "function", method);
        assert.throws(() => Reflect.apply(invoke, owner, args), {
          name: "ReadLaneWriteRefusedError", code: "read-lane-write-refused", member,
          message: "read-lane-write-refused",
        });
      }
    } else {
      admission = scope === "initial" ? adoptFlatStore(workspace, lifetime)
        : scope === "dashboard" ? RuntimeAdmission.acquireDashboard(workspace, "shared", lifetime)
        : RuntimeAdmission.acquireMachine(workspace, "exclusive", lifetime);
      assert.deepEqual(await observeCalls(admission, calls), expectedOrdinaryCalls(scope === "dashboard" ? "shared" : "exclusive", scope === "initial"));
    }
  } finally {
    admission?.release();
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it("admits unbound conversion only through the exclusive profile initialization owner", async () => {
  const fixture = await createBoundProfileFixture({ pending: "onboarding" });
  try {
    rmSync(fixture.path);
    plantSchemaSix(fixture.path);
    assert.equal(fixture.admission.assertProfileMigration(fixture.path, 6), "setup");
    await withOfflineMaintenance(fixture.admission, async () => {
      const stopped = fixture.admission.forStoppedProfileUpgrade();
      try {
        const locks = join(fixture.workspace, rebuildRuntimeIsolation.processLockRoot);
        stopped.assertStoppedProfileUpgrade(fixture.path, locks);
        stopped.assertStoppedAuthorityBackup(fixture.path, locks);
        stopped.assertAuthorityBackupWrite(join(fixture.stateRoot, "backups", "authority"));
        const source = stopped.authorityBackupExpectedSource();
        assert.equal(source.kind, "unbound-predecessor");
      } finally { if (stopped !== fixture.admission) stopped.release(); }
    });
  } finally { await fixture.close(); }
});

it("grants a ready predecessor's stopped upgrade, migration and authority backup", async () => {
  const fixture = await readyBoundEight();
  const operation = fixture.acquireRestore();
  let owner: RuntimeAdmission | undefined;
  try {
    const ready = await fixture.machine.forStoppedProfileUpgrade(browserClosure, fixture.claim, operation, systemClock, hostFacts);
    owner = ready;
    assert.equal(ready.assertReadyStoppedProfileUpgradeOwner(fixture.machine), "manual");
    assert.throws(() => ready.assertReadyStoppedProfileLayoutOwner(fixture.machine), { message: stoppedUpgradeOwnerRequired });
    assert.equal(ready.profileMaintenanceSchemaVersion(), 8);
    const source = AuthorityDatabase.inspectStoppedUpgrade(ready, fixture.path, fixture.processLockRoot, systemClock);
    assert.equal(ready.assertProfileMigration(fixture.path, 8, source.authorityContentFingerprint), "ready");
    ready.assertStoppedProfileUpgrade(fixture.path, fixture.processLockRoot);
    ready.assertStoppedAuthorityBackup(fixture.path, fixture.processLockRoot);
    ready.assertAuthorityBackupWrite(join(fixture.stateRoot, "backups", "authority"));
    assert.deepEqual(ready.authorityBackupExpectedSource(), { kind: "profile", binding: fixture.binding });
    ready.assertAuthorityBackupSource(fixture.path, source.authorityContentFingerprint);
    assert.throws(() => ready.assertAuthorityBackupSource(fixture.path, "0".repeat(64)), { message: "profile-stopped-upgrade-source-changed" });
  } finally { owner?.release(); operation.release(); await fixture.close(); }
});

it("grants startup and layout owners their own stopped profile purposes", async () => {
  const fixture = await createBoundProfileFixture();
  const id = fixture.admission.profileBinding.profileId;
  fixture.admission.release();
  fixture.machine.release();
  const lease = acquireInstallation(fixture.workspace, "exclusive", fixture.lifetime);
  const machine = RuntimeAdmission.fromInstallationLease(lease);
  try {
    await withOfflineMaintenance(machine, async operation => {
      const startup = await machine.forStartupProfileUpgrade(browserClosure, id, operation, systemClock, hostFacts);
      try {
        assert.equal(startup.assertReadyStoppedProfileUpgradeOwner(machine), "startup");
        startup.assertStartupUpgradeLease(lease);
        assert.equal(startup.preservesUnfinishedProfileState(), true);
        assert.equal(startup.stoppedUpgradeLogout(), undefined);
        await startup.completeStartupUpgradeLogout();
      } finally { startup.release(); }
      await assert.rejects(startup.completeStartupUpgradeLogout(), { message: releasedAdmission });
      const layout = await machine.forStoppedProfileLayout(browserClosure, id, operation, systemClock, hostFacts);
      try {
        layout.assertReadyStoppedProfileLayoutOwner(machine);
        assert.throws(() => layout.assertReadyStoppedProfileUpgradeOwner(machine), { message: stoppedUpgradeOwnerRequired });
        assert.throws(() => layout.assertStartupUpgradeLease(lease), { message: "profile-startup-upgrade-lease-required" });
        assert.throws(() => layout.assertProfileMigration(fixture.path, CURRENT_AUTHORITY_SCHEMA_VERSION), { message: "fixed-layout-schema-mutation-refused" });
      } finally { layout.release(); }
    });
  } finally { machine.release(); await fixture.close(); }
});

it("admits stopped profile reads, backup, repair, and protected settings only from their owners", async () => {
  const fixture = await createBoundProfileFixture();
  const profileId = fixture.admission.profileBinding.profileId;
  const processLockRoot = join(fixture.workspace, rebuildRuntimeIsolation.processLockRoot);
  try {
    fixture.admission.checks.assertCredentialRead();
    await withOfflineMaintenance(fixture.machine, async operation => {
      const stopped = fixture.machine.profiles.admitStoppedProfile(profileId, operation);
      try {
        stopped.assertStoppedAuthorityBackup(fixture.path, processLockRoot);
        assert.throws(() => stopped.assertStoppedProtectedSettingsUpgrade(), { message: stoppedSettingsRequired });
        assert.throws(() => stopped.checks.assertCredentialRead(), { message: "profile-settlement-credential-read-refused" });
      } finally { stopped.release(); }
      const backup = fixture.machine.profiles.admitStoppedProfileBackup(profileId, operation);
      try {
        backup.assertStoppedAuthorityBackup(fixture.path, processLockRoot);
        assert.throws(() => backup.profiles.assertStoppedStartupRecoveryDatabase(fixture.path), { message: startupRecoveryRequired });
      } finally { backup.release(); }
      const repair = fixture.machine.profiles.admitStoppedProfileRepair(profileId, operation);
      try { repair.profiles.assertStoppedStartupRecoveryDatabase(fixture.path); }
      finally { repair.release(); }
      const settings = fixture.machine.profiles.admitStoppedProfileSettingsUpgrade(profileId, operation);
      try {
        settings.assertStoppedProtectedSettingsUpgrade();
        assert.throws(() => settings.assertStoppedProtectedSettingsWrite(), { message: "protected-settings-upgrade-verified-backup-required" });
        const closure = await prepareStoppedBackupClosure(browserClosure, settings, operation, systemClock, processLockRoot);
        const report = await backupStoppedAuthority(closure, settings, fixture.stateRoot, systemClock, processLockRoot, operation, "schema-migration");
        const manifest = report.manifests.at(-1);
        assert.ok(manifest);
        const manifestPath = `backups/authority/${manifest.backupFileName}.manifest.json`;
        await settings.qualifyStoppedProtectedSettingsUpgrade({ closure, operation, clock: systemClock, processLockRoot, backupManifestPath: join(fixture.stateRoot, manifestPath) });
        const proof = settings.assertStoppedProtectedSettingsWrite();
        assert.deepEqual(proof, { sourceFingerprint: manifest.authorityContentFingerprint, backupSha256: manifest.sha256 });
        const statement = conversionStatement(settings.profileBinding, proof.sourceFingerprint,
          { manifestPath, sha256: manifest.sha256, authorityGeneration: manifest.authorityGeneration });
        const evidenceSchemaMac = settings.sealStoppedEvidenceSchemaConversion(statement);
        assert.match(evidenceSchemaMac, /^[0-9a-f]{64}$/u);
        const record = { ...statement, evidenceSchemaMac };
        settings.assertEvidenceSchemaConversion(record);
        assert.throws(() => settings.assertEvidenceSchemaConversion({ ...record, evidenceSchemaMac: "0".repeat(64) }), { message: "evidence-schema-conversion-seal-invalid" });
        settings.assertAuthorityBackupSource(fixture.path, proof.sourceFingerprint);
      } finally { settings.release(); }
    });
  } finally { await fixture.close(); }
});

it("grants the flat archive and clean-start calls only to stopped machine custody", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "stopped-flat-scope-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  try {
    const initial = adoptFlatStore(workspace, lifetime);
    initial.release();
    const machine = RuntimeAdmission.acquireStoppedMachineControlMaintenance(workspace, lifetime);
    try {
      assert.throws(() => RuntimeAdmission.acquireStoppedMachineControlMaintenance(workspace, lifetime),
        { message: "This offline operation is busy, expired or used. Your data is kept. (offline-maintenance-busy)" });
      assert.equal(machine.machine.requiresFlatStoreMigration(), true);
      const flat = await machine.forStoppedFlatBackup();
      try {
        const path = join(flat.stateRoot, "state.db");
        assert.equal(flat.checks.isFlatBackup(), true);
        assert.equal(flat.checks.isInstallation(), false);
        assert.equal(flat.profileMaintenanceSchemaVersion(), 6);
        assert.equal(flat.flatBackupTiming(), undefined);
        flat.assertStoppedAuthorityBackup(path, join(workspace, rebuildRuntimeIsolation.processLockRoot));
        assert.throws(() => flat.assertStoppedProfileUpgrade(path, join(workspace, rebuildRuntimeIsolation.processLockRoot)), { message: "flat-backup-upgrade-refused" });
        assert.throws(() => flat.assertAuthorityBackupWrite(join(flat.stateRoot, "backups", "authority")), { message: "flat-backup-archive-only" });
        assert.throws(() => flat.assertAuthorityBackupSource(path, "a".repeat(64)), { message: "flat-backup-archive-only" });
        assert.throws(() => flat.authorityBackupExpectedSource(), { message: "flat-backup-archive-only" });
        assert.throws(() => flat.machine.requiresFlatStoreMigration(), { message: "profile-machine-authority-required" });
      } finally { flat.release(); }
    } finally { machine.release(); }
    const clean = RuntimeAdmission.acquireStoppedMachineControlMaintenance(workspace, lifetime);
    const proveUnused = vi.spyOn(processClosure, "proveProfileRootsUnused").mockImplementation(() => {});
    try { await clean.startCleanFlatStore(browserClosure); }
    finally { proveUnused.mockRestore(); clean.release(); }
    assert.equal(existsSync(join(workspace, rebuildRuntimeIsolation.stateRoot, "state.db")), false);
  } finally { await lifetime.close(); rmSync(workspace, { recursive: true, force: true }); }
});

it("grants stopped control and incomplete-publication inventory to the issued owners", async () => {
  const fixture = await createHistoricalIncompleteProfileFixture();
  try {
    writeStoppedProfileControlPredecessor(fixture, 1);
    const stopped = RuntimeAdmission.acquireStoppedMachineControlMaintenance(fixture.workspace, fixture.lifetime);
    try {
      const operation = stopped.machine.maintenanceOperation();
      const control = stopped.machine.beginStoppedMachineControlUpgrade(operation);
      try {
        const claim = control.profileInventory(fixture.profileId);
        assert.throws(() => RuntimeAdmission.forStoppedControlInventory({ ...claim }), { message: "runtime-control: profile-control-upgrade-inventory-unissued" });
        const inventory = RuntimeAdmission.forStoppedControlInventory(claim);
        try {
          const source = inventory.readStoppedControlCredentialInventorySource(claim);
          assert.equal(source.binding.profileId, fixture.profileId);
          assert.throws(() => stopped.readStoppedControlCredentialInventorySource(claim), { message: "stopped-control-inventory-unissued" });
          inventory.assertAuthorityBackupWrite(source.backupDirectory);
        } finally { inventory.release(); }
      } finally { releaseStoppedMachineControlUpgrade(control, operation, false, { admission: stopped }); }
    } finally { stopped.release(); }
    await convertHistoricalIncompleteProfileFixture(fixture);
    const maintenance = RuntimeAdmission.acquireStoppedMachineControlMaintenance(fixture.workspace, fixture.lifetime);
    try {
      assert.equal(await maintenance.upgradeBrowserRoots(browserProbe, systemClock), "current");
      const inventory = maintenance.forStoppedIncompleteProfileInventory(fixture.profileId);
      try { inventory.assertStoppedIncompleteProfileInventory(); }
      finally { inventory.release(); }
      // Reclassification obtains the registration from its inventory under the same installation lease.
      await maintenance.reclassifyIncompleteProfileAsDraft(fixture.profileId);
      assert.equal(maintenance.readProfileRegistry().profiles.length, 0);
    } finally { maintenance.release(); }
  } finally { await fixture.close(); }
});
