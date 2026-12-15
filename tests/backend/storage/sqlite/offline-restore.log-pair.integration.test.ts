import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { startupStandingForProfile } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { acquireRecoveryRuntimeRestore } from "../../../../src/backend/storage/admission/admission.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { readAuthorityRestoreJournal } from "../../../../src/backend/storage/admission/installation-recovery.js";
import * as browserInventory from "../../../../src/backend/storage/maintenance/profile-inventory.js";
import { upgradeProfileAtStartup } from "../../../../src/backend/storage/maintenance/upgrade.js";
import { backupLogPaths, verifyBackupManifestAtPath } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { AUTHORITY_APPLICATION_ID, CURRENT_AUTHORITY_SCHEMA_VERSION, SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { OfflineAuthorityRestoreService, OfflineRestoreFailure, resumeAutomaticAuthorityRestore } from "../../../../src/backend/storage/sqlite/offline-restore.js";
import { RUN_PAUSE_ORIGIN_SCHEMA_VERSION } from "../../../../src/models/config/authority-schema-versions.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { boundProfileCredentials, createBoundProfileFixture, prepareUnenrolledPredecessor } from "../../../support/helpers/admission-fixture.js";

type Profile = Awaited<ReturnType<typeof createBoundProfileFixture>>;
const SOURCE_VERSION = RUN_PAUSE_ORIGIN_SCHEMA_VERSION;

function plantPredecessor({ path, admission }: Profile, at: string): void {
  const { installationId, profileId } = admission.profileBinding;
  for (const suffix of ["", "-shm", "-wal", "-journal"]) rmSync(path + suffix, { force: true });
  using database = new DatabaseSync(path);
  const statements = SQLITE_MIGRATIONS.filter(migration => migration.version <= SOURCE_VERSION).flatMap(migration => migration.statements);
  for (const statement of statements) database.exec(statement);
  database.exec(`PRAGMA application_id=${AUTHORITY_APPLICATION_ID}; PRAGMA user_version=${SOURCE_VERSION}`);
  database.prepare(`INSERT INTO database_states (id, schema_version, authority_generation, updated_at,
    search_generation, search_state, installation_id, profile_id) VALUES (1, ?, 0, ?, 0, 'ready', ?, ?)`)
    .run(SOURCE_VERSION, at, installationId, profileId);
  chmodSync(path, 0o600);
}

async function replayRestore(profile: Profile, processLockRoot: string, clock: ReturnType<typeof manualClock>): Promise<void> {
  const pending = readAuthorityRestoreJournal(profile.workspace);
  assert.ok(pending);
  const operationId = pending.restore.operationId;
  profile.machine.release();
  const operation = profile.lifetime.beginOfflineMaintenance(profile.workspace);
  let recovery: ReturnType<typeof acquireRecoveryRuntimeRestore> | undefined;
  try {
    recovery = acquireRecoveryRuntimeRestore(profile.workspace, profile.lifetime, operationId, operation);
    using _nativeBrowserProof = process.platform === "linux"
      ? vi.spyOn(browserInventory, "probeAutomaticRestoreBrowsersClosed").mockResolvedValueOnce(undefined) : undefined;
    const report = await resumeAutomaticAuthorityRestore({ admission: recovery.admission, operationId, processLockRoot,
      restoreAdmission: operation, browserClosure: profileBrowserClosure, clock });
    assert.equal(report.state, "settled");
  } finally {
    operation.release();
    recovery?.admission.release();
  }
}

it.each(["direct restore", "interrupted replay"] as const)("upgrades a schema-60 backup with its original log pair after %s", async mode => {
  const profile = await createBoundProfileFixture();
  const clock = manualClock(new Date("2026-12-07T00:00:00Z"));
  const { workspace, stateRoot, path, admission } = profile;
  const processLockRoot = join(workspace, rebuildRuntimeIsolation.processLockRoot);
  const profileId = admission.profileBinding.profileId;
  const upgrade = (machine: Profile["machine"]) => upgradeProfileAtStartup(profileBrowserClosure, machine, profileId, { hostFacts: { primaryDisplay: null }, clock });
  try {
    prepareUnenrolledPredecessor(profile.machine, profileId);
    plantPredecessor(profile, clock.now().toISOString());
    assert.equal((await upgrade(profile.machine)).state, "upgraded");
    const directory = join(stateRoot, "backups", "authority");
    const [manifestName] = readdirSync(directory).filter(name => name.endsWith(".manifest.json"));
    assert.ok(manifestName);
    const manifestPath = join(directory, manifestName);
    const verified = await verifyBackupManifestAtPath(admission, manifestPath);
    assert.equal(verified.manifest.schemaVersion, SOURCE_VERSION);
    const expectedLogs = backupLogPaths(verified.backupPath).map(logPath => readFileSync(logPath));
    const liveLogs = [join(stateRoot, "timeline.db"), join(stateRoot, "dashboard.db")];
    for (const logPath of liveLogs) {
      writeFileSync(logPath, "stale live log", { mode: 0o600 });
      writeFileSync(`${logPath}-wal`, "stale live WAL", { mode: 0o600 });
    }
    const service = new OfflineAuthorityRestoreService(profileBrowserClosure, admission,
      { authorityPath: path, suspectDirectory: join(stateRoot, "backups", "suspects"), busyTimeoutMs: 250, processLockRoot },
      async () => assert.fail("predecessor projection must wait for upgrade"), clock, {
        copyFile: copyFileSync,
        atomicReplace(source, target) {
          renameSync(source, target);
          if (mode === "interrupted replay") throw new Error("fixture interrupted after authority replacement");
        },
      }, boundProfileCredentials(admission));
    const restore = service.restore({ manifestPath }, admission.machine.acquireOfflineMaintenance());
    if (mode === "interrupted replay") {
      await assert.rejects(restore, error => error instanceof OfflineRestoreFailure && error.authorityState === "replaced"
        && error.message.includes("fixture interrupted after authority replacement"));
      await replayRestore(profile, processLockRoot, clock);
    } else assert.equal((await restore).schemaVersion, SOURCE_VERSION);

    assert.equal(readAuthorityRestoreJournal(workspace), undefined);
    const restoredLogs = liveLogs.map(logPath => existsSync(logPath) ? readFileSync(logPath) : undefined);
    for (const logPath of liveLogs) assert.equal(existsSync(`${logPath}-wal`), false);
    const machine = mode === "interrupted replay" ? acquireEntrypointAdmission(workspace, "exclusive", profile.lifetime) : profile.machine;
    try {
      const report = await upgrade(machine);
      assert.equal(report.state, "upgraded");
      assert.equal(report.fromSchemaVersion, SOURCE_VERSION);
      assert.equal(report.toSchemaVersion, CURRENT_AUTHORITY_SCHEMA_VERSION);
      assert.deepEqual(restoredLogs, expectedLogs);
    } finally { if (machine !== profile.machine) machine.release(); }
  } finally { await profile.close(); }
});

it.each(["unchanged", "changed", "lost"] as const)("retries a pre-COMMIT upgrade only for the authenticated predecessor (%s)", async kind => {
  const profile = await createBoundProfileFixture(), clock = manualClock(new Date("2026-12-07T00:00:00Z"));
  const { workspace, lifetime, path, machine } = profile, { profileId } = profile.admission.profileBinding;
  const pin = join(workspace, ".tracker", "control", `stopped-store-${profileId}.pin`);
  try {
    prepareUnenrolledPredecessor(machine, profileId);
    plantPredecessor(profile, clock.now().toISOString());
    const { value: exec } = Object.getOwnPropertyDescriptors(DatabaseSync.prototype).exec;
    assert.ok(exec);
    const fault = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === "COMMIT" && existsSync(pin)) throw new Error("fixture-upgrade-before-commit");
      exec.call(this, sql);
    });
    try {
      await assert.rejects(upgradeProfileAtStartup(profileBrowserClosure, machine, profileId, { hostFacts: { primaryDisplay: null }, clock }),
        /fixture-upgrade-before-commit/u);
    } finally { fault.mockRestore(); }
    const pending = readFileSync(pin);
    profile.admission.release();
    machine.release();
    {
      using source = new DatabaseSync(path);
      assert.equal(source.prepare("PRAGMA user_version").get()?.user_version, SOURCE_VERSION);
      if (kind === "changed") source.prepare("UPDATE database_states SET updated_at=? WHERE id=1").run("2026-12-06T23:59:59.000Z");
    }
    if (kind === "lost") rmSync(path);
    await initializeRegisteredPersonStores(workspace, lifetime, { primaryDisplay: null }, clock);
    const standing = startupStandingForProfile(lifetime, profileId);
    if (kind === "unchanged") {
      assert.equal(standing?.standing, "open");
      using upgraded = new DatabaseSync(path, { readOnly: true });
      assert.equal(upgraded.prepare("PRAGMA user_version").get()?.user_version, CURRENT_AUTHORITY_SCHEMA_VERSION);
      assert.notDeepEqual(readFileSync(pin), pending);
    } else {
      assert.equal(standing?.standing, "held");
      assert.deepEqual(readFileSync(pin), pending);
      assert.equal(existsSync(path), kind === "changed");
    }
  } finally { await profile.close(); }
});
