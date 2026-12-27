import assert from "node:assert/strict";
import nativeFs, { constants, copyFileSync, existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, renameSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { join, relative } from "node:path";
import { beforeAll, describe, it, vi } from "vitest";
import { initializeDashboard } from "../../../../src/backend/app/bootstrap/secure-env-bootstrap.js";
import * as windowsPaths from "../../../../src/backend/storage/windows-private-path.js";
import { backupFailure, checkTraceCleanup, traceBackup } from "./custody-availability.windows-diagnostics.js";
import { backupRefusalMessage } from "../../../../src/backend/storage/maintenance/windows-backup-custody.js";
import { readPendingShutdownBackup } from "../../../../src/backend/storage/maintenance/shutdown-backup-launch.js";
import { backupRegisteredPeopleAtCleanShutdown } from "../../../../src/backend/app/composition/shutdown-backup.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthorityBackupService, verifiedBackupFiles, verifyBackupManifestAtPath } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { inspectOpenDatabase, openAuthorityBackupSourceReadOnly } from "../../../../src/backend/storage/sqlite/backup-inspection.js";
import { StorageMaintenanceCustodyUnavailableError, type StorageMaintenanceOperation } from "../../../../src/backend/storage/maintenance/custody-availability.js";
import { initializeRegisteredPersonStores, upgradeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { RegisteredPersonUpgradeRefusedError } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { composeDashboardApplication } from "../../../../src/backend/app/composition/dashboard/compose.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { createProfileRegistry } from "../../../../src/backend/profiles/registry.js";
import { captureNode } from "../../../support/helpers/owned-child.js";
import { credentialKeychainTestEnvironment } from "../../../support/helpers/credential-keychain-fake.js";
import { checkWindowsControlIntent } from "./custody-availability.windows-control.js";
import { crashBackup, checkInterruptedBackup, checkBackupFailure } from "./custody-availability.windows-backup.js";
import { useWindowsProfileTemplate, type WindowsProfileCopy } from "../../../support/helpers/windows-profile-template.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { boundProfileCredentials } from "../../../support/helpers/admission-fixture.js";
import { healthyRuntimePreflightRunners } from "../../../support/fixtures/preflight-seams.js";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { OfflineAuthorityRestoreService } from "../../../../src/backend/storage/sqlite/offline-restore.js";
import { AuthorityBackupManifestSchema } from "../../../../src/backend/storage/sqlite/recovery-contracts.js";
import { authoritySourceDatabaseIdentity } from "../../../../src/backend/storage/sqlite/database-identity.js";
import { resumeShutdownBackupRetirement } from "../../../../src/backend/storage/maintenance/clean-shutdown-backups.js";
import { createPrivateDirectory, writePrivateStage } from "../../../../src/backend/storage/private-path.js";
import { restoreSchema19RunSettlementFixture } from "../../../support/fixtures/storage/historical-run-schema.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { initialSettingsFileRecord } from "../../../../src/models/config/settings.js";
import { ConfigSnapshotRecordSchema } from "../../../../src/models/config/snapshot.js";
import { TimelineAppendSchema } from "../../../../src/models/events/timeline.js";
import { runClaim } from "../../../../src/models/run/record.js";
import { deriveWriteAuthorityReason } from "../../../../src/rules/write-safety/write-authority-reason.js";
import { ATOMIC_WRITE_COMMIT, CONFIG_SNAPSHOT, WRITE_ATTEMPT, WRITE_INTENT_ATTEMPTING } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { seedAtomicWriteOwner } from "../../../support/helpers/timeline-write-fixture.js";
import { fenceWriteFixture } from "../../../support/helpers/write-fence-fixture.js";
const clock = manualClock(new Date("2026-11-04T02:00:00.000Z"));
function assertRefusal(error: unknown, operation: StorageMaintenanceOperation): boolean {
  assert.ok(error instanceof StorageMaintenanceCustodyUnavailableError);
  assert.equal(error.constructor, StorageMaintenanceCustodyUnavailableError);
  assert.equal(error.code, "STORAGE_MAINTENANCE_CUSTODY_UNAVAILABLE");
  assert.equal(error.operation, operation);
  return true;
}
function workspaceSnapshot(root: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const visit = (directory: string) => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name), stat = lstatSync(path), key = relative(root, path);
      if (stat.isSymbolicLink()) entries[key] = `symlink:${readlinkSync(path)}`;
      else if (stat.isDirectory()) { entries[key] = "directory"; visit(path); }
      else entries[key] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  };
  visit(root);
  return entries;
}
const payloadObserver: { reads?: ReturnType<typeof spyOnOpenSync>; watchers: number } = { watchers: 0 };
function spyOnOpenSync() {
  const reads = vi.spyOn(nativeFs, "openSync");
  syncBuiltinESMExports();
  return reads;
}
function watchPayloadReads(paths: readonly string[]) {
  const watched = new Set(paths), reads = payloadObserver.reads ??= spyOnOpenSync(), start = reads.mock.calls.length;
  payloadObserver.watchers += 1;
  let open = true;
  return {
    assertUnread() { assert.deepEqual(reads.mock.calls.slice(start).filter(args => watched.has(String(args[0]))), [], "maintenance payload opened before refusal"); },
    close() {
      if (!open) return;
      open = false;
      payloadObserver.watchers -= 1;
      if (payloadObserver.watchers > 0) return;
      payloadObserver.reads = undefined;
      reads.mockRestore();
      syncBuiltinESMExports();
    },
  };
}
function parkUnknown(database: AuthorityDatabase, path: string, stateRoot: string) {
  const resolved = resolveConfigWithProvenance(initialSettingsFileRecord().settings, { primaryDisplay: null }, clock,
    { stateRoot, artifactRoot: join(stateRoot, "artifacts") });
  const snapshot = ConfigSnapshotRecordSchema.parse({ ...CONFIG_SNAPSHOT, config: resolved.config, fingerprint: resolved.fingerprint, provenance: resolved.provenance });
  seedAtomicWriteOwner(database, { ...ATOMIC_WRITE_COMMIT,
    transaction: { ...ATOMIC_WRITE_COMMIT.transaction, configFingerprint: snapshot.fingerprint } }, path, { preferredPoolIndex: 2, snapshot });
  fenceWriteFixture(database, { intent: WRITE_INTENT_ATTEMPTING, attempt: WRITE_ATTEMPT }, path);
  const run = database.authority.runs.get(WRITE_INTENT_ATTEMPTING.runId); assert.ok(run);
  const claim = runClaim(run); assert.ok(claim);
  const now = clock.now().toISOString();
  database.authority.writeIntents.parkAttempt({ writeIntentId: WRITE_INTENT_ATTEMPTING.writeIntentId, generation: 1, expectedVersion: 1,
    code: "unknown", message: "synthetic-unresolved-submit", authorityReason: deriveWriteAuthorityReason("recovery-probe-unknown", "probe", "synthetic-unresolved-submit"), now });
  assert.equal(database.authority.runs.transition({ runId: run.envelope.runId, expectedVersion: run.version,
    claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration }, lifecycle: { state: "parked-write", writeIntentId: WRITE_INTENT_ATTEMPTING.writeIntentId,
      intentGeneration: 1, parkedAt: now, code: "unknown", message: "synthetic-unresolved-submit" }, now }).state, "applied");
  return { intent: database.authority.writeIntents.get(WRITE_INTENT_ATTEMPTING.writeIntentId), run: database.authority.runs.get(run.envelope.runId) };
}
function copyBackupLog(root: string, backup: string, name: "timeline" | "dashboard") {
  const source = join(root, `${name}.db`), target = `${backup}.${name}.db`;
  assert.equal(lstatSync(`${source}-wal`, { throwIfNoEntry: false })?.size ?? 0, 0);
  copyFileSync(source, target, constants.COPYFILE_EXCL);
  const bytes = readFileSync(target);
  return { byteSize: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}
async function writeInspectedTestBackup(f: WindowsProfileCopy, createdAt: string) {
  assert.equal(existsSync(`${f.path}-wal`), false, "close the owned SQLite writer before copying test bytes");
  assert.equal(existsSync(`${f.path}-shm`), false);
  const binding = f.admission.profileBinding, directory = join(f.stateRoot, "backups", "authority");
  createPrivateDirectory(directory, { recursive: true, mode: 0o700 });
  const stagedPath = join(directory, `.native-test-${randomUUID()}.sqlite`);
  copyFileSync(f.path, stagedPath, constants.COPYFILE_EXCL);
  const raw = new DatabaseSync(stagedPath, { readOnly: true });
  let observed: ReturnType<typeof inspectOpenDatabase>;
  try { observed = inspectOpenDatabase(raw); } finally { raw.close(); }
  assert.equal(observed.installationId, binding.installationId); assert.equal(observed.profileId, binding.profileId);
  const backupFileName = `authority-g${observed.authorityGeneration}-${Date.parse(createdAt)}-${randomUUID()}.shutdown.sqlite`, path = join(directory, backupFileName);
  renameSync(stagedPath, path);
  const bytes = readFileSync(path);
  const manifest = AuthorityBackupManifestSchema.parse({ kind: "hrauto-authority-backup", manifestVersion: 4,
    logFiles: { timeline: copyBackupLog(f.stateRoot, path, "timeline"), dashboard: copyBackupLog(f.stateRoot, path, "dashboard") },
    backupFileName, sourceDatabaseIdentity: authoritySourceDatabaseIdentity({ kind: "profile", binding }),
    applicationId: observed.applicationId, schemaVersion: observed.schemaVersion, ...binding, pageCount: observed.pageCount, authorityGeneration: observed.authorityGeneration,
    authorityContentFingerprint: observed.authorityContentFingerprint, createdAt, byteSize: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
    verification: { state: "verified", observedFrom: "backup-copy", observedAt: createdAt,
      applicationId: observed.applicationId, schemaVersion: observed.schemaVersion, ...binding, pageCount: observed.pageCount, authorityGeneration: observed.authorityGeneration,
      authorityContentFingerprint: observed.authorityContentFingerprint, quickCheck: observed.quickCheck,
      foreignKeyViolations: observed.foreignKeyViolations, invariantViolations: observed.invariantViolations, exactTableRegistry: observed.exactTableRegistry } });
  const manifestPath = `${path}.manifest.json`;
  writePrivateStage(manifestPath, Buffer.from(JSON.stringify(manifest)));
  const verified = await verifyBackupManifestAtPath(f.admission, manifestPath);
  assert.deepEqual(verified.manifest, manifest); assert.equal(verified.backupPath, path);
  return { path, manifestPath, files: verifiedBackupFiles(verified) };
}
function databaseFiles(root: string) {
  return readdirSync(root).filter(name => /^(state|timeline|dashboard)\.db(?:-|$)/u.test(name)).sort().map(name => {
    const path = join(root, name);
    const { dev, ino, size, mtimeNs, ctimeNs } = lstatSync(path, { bigint: true });
    return { name, dev, ino, size, mtimeNs, ctimeNs, digest: createHash("sha256").update(readFileSync(path)).digest("hex") };
  });
}
function refused(error: unknown, reason: string, injected?: boolean) {
  const { stage, cause } = backupFailure(error);
  const wrapped = error instanceof Error && error.name === "AutomaticShutdownBackupError" && error.cause !== undefined;
  if (injected !== undefined && (!wrapped || cause?.message !== reason)) assert.fail(`stage=${stage ?? "unknown"} injected=${injected}`);
  assert.ok(wrapped && cause);
  assert.equal(cause.message, reason);
  return true;
}
describe.skipIf(process.platform !== "win32")("actual Windows maintenance custody", () => {
  it("releases unfinished backup tracing without replacing a later query hook", checkTraceCleanup);
  const profiles = useWindowsProfileTemplate(clock);
  const openProfile = profiles.openProfile.bind(profiles);
  it("keeps current Windows control usable and refuses a stray upgrade intent under the held lease", () => checkWindowsControlIntent(openProfile, workspaceSnapshot));
  it.each(["copy", "prior writer", "new journal", "hot journal"])("preserves stopped Windows WAL files during %s", async scenario => {
    await using f = await openProfile();
    const directory = join(f.stateRoot, "backups", "authority");
    const donor = join(f.workspace, "donor.db");
    const timestamp = "2026-11-04T02:00:01.000Z";
    f.admission.release();
    f.machine.release();
    copyFileSync(f.path, donor);
    {
      using database = new DatabaseSync(donor);
      database.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
      assert.notEqual(database.prepare("SELECT updated_at FROM database_states").get()?.updated_at, timestamp);
      assert.equal(database.prepare("UPDATE database_states SET updated_at=? WHERE id=1").run(timestamp).changes, 1);
      copyFileSync(donor, f.path);
      copyFileSync(donor + "-wal", f.path + "-wal");
    }
    const journal = f.path + "-journal";
    if (scenario === "hot journal") writePrivateStage(journal, Buffer.from("unsettled"));
    const before = databaseFiles(f.stateRoot);
    const open = nativeFs.openSync;
    const writer = scenario === "prior writer" ? open(f.path, "r+") : undefined;
    let held = false;
    const publish = windowsPaths.publishWindowsPrivateFile;
    let simultaneous = 0;
    const publication = vi.spyOn(windowsPaths, "publishWindowsPrivateFile").mockImplementation((stage, target) => {
      if (target.endsWith(".manifest.json")) {
        for (const name of ["state.db", "state.db-wal", "timeline.db", "dashboard.db"]) {
          assert.throws(() => nativeFs.closeSync(open(join(f.stateRoot, name), "r+")), { code: "EBUSY" });
        }
        simultaneous++;
      }
      publish(stage, target);
    });
    const spy = vi.spyOn(nativeFs, "openSync").mockImplementation((path, flags, mode) => {
      if (!held && String(path).endsWith("authority.sqlite") && flags === "wx") {
        held = true;
        for (const source of [f.path, f.path + "-wal"]) {
          assert.throws(() => nativeFs.closeSync(open(source, "r+")), { code: "EBUSY" });
          assert.throws(() => renameSync(source, source + ".moved"));
        }
        if (scenario === "new journal") writePrivateStage(journal, Buffer.alloc(0));
      }
      return open(path, flags, mode);
    });
    syncBuiltinESMExports();
    try {
      const backup = backupRegisteredPeopleAtCleanShutdown(f.workspace, f.lifetime, clock);
      if (scenario === "copy") assert.deepEqual(await backup, new Set([profiles.profileId]));
      else {
        const reason = scenario === "prior writer" ? "windows-root-busy"
          : scenario === "hot journal" ? "authority-readonly-source-journal-unsettled" : "authority-readonly-source-changed";
        await assert.rejects(backup, error => refused(error, reason));
      }
    } finally {
      spy.mockRestore();
      publication.mockRestore();
      syncBuiltinESMExports();
      if (writer !== undefined) nativeFs.closeSync(writer);
    }
    if (scenario === "new journal") {
      assert.equal(lstatSync(journal).size, 0);
      nativeFs.unlinkSync(journal);
    }
    assert.equal(simultaneous, scenario === "copy" ? 1 : 0);
    assert.equal(held, scenario === "copy" || scenario === "new journal");
    assert.deepEqual(databaseFiles(f.stateRoot), before);
    const names = existsSync(directory) ? readdirSync(directory) : [];
    if (scenario !== "copy") return assert.deepEqual(names, []);
    const file = names.find(name => name.endsWith(".shutdown.sqlite"));
    assert.ok(file);
    assert.deepEqual(names.sort(), [file, file + ".manifest.json", file + ".timeline.db", file + ".dashboard.db"].sort());
    const scratch = join(f.workspace, "recovered.db");
    copyFileSync(join(directory, file), scratch);
    using recovered = new DatabaseSync(scratch, { readOnly: true });
    assert.equal(recovered.prepare("SELECT updated_at FROM database_states").get()?.updated_at, timestamp);
    assert.deepEqual(databaseFiles(f.stateRoot), before);
  });
  it.each(["killed writer", "torn frame", "checkpoint", "log only"])("reads the last Windows commit after %s", async scenario => {
    await using f = await openProfile();
    f.admission.release();
    f.machine.release();
    const log = scenario === "log only";
    const source = log ? join(f.stateRoot, "timeline.db") : f.path;
    const sql = log ? "UPDATE activity_timing_revision SET revision=revision+1 WHERE id=1" : "UPDATE database_states SET updated_at='2026-11-04T02:00:01.000Z' WHERE id=1";
    const query = log ? "SELECT revision AS value FROM activity_timing_revision" : "SELECT updated_at AS value FROM database_states";
    const child = captureNode(["--input-type=module", "-e", `
      import { DatabaseSync } from "node:sqlite";
      import { writeSync } from "node:fs";
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
      if (db.prepare(process.argv[2]).run().changes !== 1) throw new Error("missing test row");
      const expected = db.prepare(process.argv[3]).get().value;
      if (process.argv[4] === "checkpoint") db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      if (process.argv[4] === "torn frame") db.exec("UPDATE database_states SET updated_at='2026-11-05T02:00:01.000Z'");
      writeSync(1, JSON.stringify(expected));
      process.kill(process.pid, "SIGKILL");
    `, source, sql, query, scenario], { env: credentialKeychainTestEnvironment(process.env), timeoutMs: 60_000 });
    let expected: unknown;
    await assert.rejects(child, error => {
      assert.ok(error instanceof Error && "stdout" in error && typeof error.stdout === "string");
      expected = JSON.parse(error.stdout);
      return true;
    });
    const wal = source + "-wal";
    const length = lstatSync(wal).size;
    assert.equal(length === 0, scenario === "checkpoint");
    if (scenario === "torn frame") nativeFs.truncateSync(wal, length - 1);
    const before = databaseFiles(f.stateRoot);
    using trace = traceBackup("wal-shutdown");
    const settled = await backupRegisteredPeopleAtCleanShutdown(f.workspace, f.lifetime, clock)
      .catch((error: unknown) => assert.fail(`Windows WAL shutdown failed. ${backupRefusalMessage(error)} stage=${backupFailure(error).stage ?? "unknown"}`));
    trace.phase("wal-readback");
    assert.deepEqual(settled, new Set([profiles.profileId]));
    const directory = join(f.stateRoot, "backups", "authority");
    const file = readdirSync(directory).find(name => name.endsWith(log ? ".sqlite.timeline.db" : ".shutdown.sqlite"));
    assert.ok(file);
    using recovered = new DatabaseSync(join(directory, file), { readOnly: true });
    assert.equal(recovered.prepare(query).get()?.value, expected);
    assert.deepEqual(databaseFiles(f.stateRoot), before);
  });
  async function captureBackup(at: typeof clock) {
    await using f = await openProfile();
    f.admission.release();
    f.machine.release();
    const settled = await backupRegisteredPeopleAtCleanShutdown(f.workspace, f.lifetime, at).catch((error: unknown) =>
      assert.fail(`Windows backup setup failed. ${backupRefusalMessage(error)} ${backupFailure(error).stage ?? "unknown"}`));
    assert.deepEqual(settled, new Set([profiles.profileId]));
    const directory = join(f.stateRoot, "backups", "authority"), names = readdirSync(directory);
    const file = names.find(name => name.endsWith(".shutdown.sqlite"));
    assert.ok(file);
    assert.deepEqual(names.sort(), [file, file + ".manifest.json", file + ".timeline.db", file + ".dashboard.db"].sort());
    return new Map(names.map(name => [name, readFileSync(join(directory, name))] as const));
  }
  function installBackup(f: WindowsProfileCopy, backup: ReadonlyMap<string, Buffer>) {
    const directory = join(f.stateRoot, "backups", "authority");
    createPrivateDirectory(directory, { recursive: true, mode: 0o700 });
    for (const [name, bytes] of backup) {
      const path = join(directory, name);
      writePrivateStage(path, bytes);
      assert.equal(lstatSync(path).nlink, 1);
      assert.ok(readFileSync(path).equals(bytes), "prior backup copy changed");
    }
    assert.equal(readdirSync(directory).length, 4);
    return directory;
  }
  let priorBackup: ReadonlyMap<string, Buffer>;
  beforeAll(async () => { priorBackup = await captureBackup(clock); });
  it.each(["commit", "new WAL", "WAL at manifest move"])("discards the Windows attempt after a late %s", async scenario => {
    await using f = await openProfile();
    f.admission.release();
    f.machine.release();
    const directory = installBackup(f, priorBackup), previous = workspaceSnapshot(directory);
    assert.equal(Object.keys(previous).filter(name => name.endsWith(".manifest.json")).length, 1);
    assert.equal(existsSync(join(f.stateRoot, "dashboard.db-wal")), false);
    const publish = windowsPaths.publishWindowsPrivateFile, chmod = nativeFs.chmodSync;
    let injected = false, after: ReturnType<typeof databaseFiles> | undefined;
    const move = vi.spyOn(windowsPaths, "publishWindowsPrivateFile").mockImplementation((stage, target) => {
      if (scenario === "WAL at manifest move" && target.endsWith(".manifest.json")) {
        injected = true;
        writePrivateStage(join(f.stateRoot, "dashboard.db-wal"), Buffer.alloc(0));
        after = databaseFiles(f.stateRoot);
      }
      publish(stage, target);
    });
    const spy = vi.spyOn(nativeFs, "chmodSync").mockImplementation((path, mode) => {
      if (scenario !== "WAL at manifest move" && String(path).endsWith(".sqlite.tmp")) {
        injected = true;
        if (scenario === "new WAL") writePrivateStage(join(f.stateRoot, "dashboard.db-wal"), Buffer.alloc(0));
        else {
          using db = new DatabaseSync(join(f.stateRoot, "timeline.db"));
          db.exec("UPDATE activity_timing_revision SET revision=revision+1");
        }
        after = databaseFiles(f.stateRoot);
      }
      chmod(path, mode);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(backupRegisteredPeopleAtCleanShutdown(f.workspace, f.lifetime, clock), error => refused(error, "authority-readonly-source-changed", injected));
    } finally {
      move.mockRestore();
      spy.mockRestore();
      syncBuiltinESMExports();
    }
    assert.ok(after, "the late change must run before the backup is refused");
    assert.deepEqual(databaseFiles(f.stateRoot), after);
    assert.deepEqual(workspaceSnapshot(directory), previous);
  });
  describe("with a verified prior shutdown", () => {
    const createdAt = "2000-01-01T00:00:00.000Z";
    let recoveryBackup: ReadonlyMap<string, Buffer>;
    beforeAll(async () => {
      recoveryBackup = await captureBackup(manualClock(new Date(createdAt)));
      await using f = await openProfile();
      const directory = installBackup(f, recoveryBackup);
      const name = readdirSync(directory).find(entry => entry.endsWith(".manifest.json"));
      assert.ok(name);
      const verified = await verifyBackupManifestAtPath(f.admission, join(directory, name));
      assert.equal(verified.manifest.createdAt, createdAt);
      assert.equal(verified.manifest.verification.observedAt, createdAt);
      assert.equal(verifiedBackupFiles(verified).length, 3);
    });
    it.each(["move", "torn", "missing", "linked", "linked move"] as const)("recovers a Windows backup after %s", async scenario => {
      await using f = await openProfile();
      installBackup(f, recoveryBackup);
      await checkInterruptedBackup(f, profiles.profileId, scenario);
    });
  });
  it.each(["close", "retention", "retry", "identity"] as const)("reports a Windows backup failure during %s", async scenario => {
    await using f = await openProfile();
    await checkBackupFailure(f, profiles.profileId, scenario);
  });
  it.each([false, true])("reconciles a crashed Windows attempt with replacement %s", async replaced => {
    await using f = await openProfile();
    AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "native-crash-recovery" },
      { clock, credentials: boundProfileCredentials(f.admission) }).close();
    await f.closeController();
    const directory = join(f.stateRoot, "backups", "authority");
    createPrivateDirectory(directory, { recursive: true, mode: 0o700 });
    assert.equal(lstatSync(f.path + "-wal", { throwIfNoEntry: false }), undefined);
    assert.equal(lstatSync(f.path + "-shm", { throwIfNoEntry: false }), undefined);
    const before = databaseFiles(f.stateRoot);
    writePrivateStage(join(directory, "unrelated"), Buffer.from("keep"));
    await crashBackup(f.workspace, directory, "copy");
    const folder = readdirSync(directory).find(name => name.endsWith(".logs.tmp"));
    assert.ok(folder);
    assert.ok(readdirSync(join(directory, folder)).some(name => name.endsWith(".sqlite.tmp")));
    assert.equal(readdirSync(directory).some(name => name.endsWith(".manifest.json")), false);
    assert.deepEqual(databaseFiles(f.stateRoot), before);
    const stage = join(folder, "state.sqlite.tmp");
    assert.ok(existsSync(join(directory, stage)));
    if (replaced) {
      renameSync(join(directory, stage), join(f.workspace, "original"));
      writePrivateStage(join(directory, stage), Buffer.from("keep replacement"));
    }
    const lifetime = await RuntimeLifetimeLock.acquire(0);
    const warnings = vi.spyOn(process.stderr, "write");
    try {
      await initializeRegisteredPersonStores(f.workspace, lifetime, { primaryDisplay: null }, clock);
      assert.equal(warnings.mock.calls.filter(([message]) => String(message).includes("An unfinished backup file could not be identified.")).length, Number(replaced));
    } finally {
      warnings.mockRestore();
      await lifetime.close();
    }
    if (replaced) assert.equal(readFileSync(join(directory, stage), "utf8"), "keep replacement");
    else assert.deepEqual(readdirSync(directory), ["unrelated"]);
    assert.deepEqual(databaseFiles(f.stateRoot), before);
  });
  it("refuses service and direct backup capture while preserving source and credentials", async () => {
    await using f = await openProfile();
    using database = AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "native-refusal" }, { clock, credentials: boundProfileCredentials(f.admission) });
    const credential = join(f.stateRoot, "credentials", "protected.json");
    const sources = databaseFiles(f.stateRoot);
    const source = readFileSync(f.path), protectedBytes = readFileSync(credential), target = join(f.stateRoot, "refused-backup.sqlite");
    const service = new AuthorityBackupService(f.admission, database.backup, { directory: join(f.stateRoot, "backups", "authority") }, clock);
    assert.throws(() => service.request({ trigger: "schema-migration", requiredGeneration: database.getMeta().authorityGeneration }), StorageMaintenanceCustodyUnavailableError);
    assert.throws(() => openAuthorityBackupSourceReadOnly(f.admission, f.path), StorageMaintenanceCustodyUnavailableError);
    await assert.rejects(database.backup.onlineBackupTo(target), StorageMaintenanceCustodyUnavailableError);
    assert.equal(existsSync(target), false);
    assert.equal(existsSync(join(f.stateRoot, "backups", "authority")), false);
    assert.deepEqual(databaseFiles(f.stateRoot), sources);
    assert.deepEqual(readFileSync(f.path), source);
    assert.deepEqual(readFileSync(credential), protectedBytes);
  });
  it("refuses ready-account deletion while preserving registry and credential files", async () => {
    await using f = await openProfile();
    const profileId = f.admission.profileBinding.profileId;
    const epoch = createProfileRegistry(f.machine).advanceSession(null);
    f.admission.release();
    const registry = f.machine.readProfileRegistry(), key = join(f.machine.stateRoot, "machine", "credential-keys", `${profileId}.json`);
    const keyBytes = readFileSync(key), source = readFileSync(f.path);
    assert.throws(() => f.machine.machine.deleteProfileAccount(profileId, epoch), StorageMaintenanceCustodyUnavailableError);
    assert.deepEqual(f.machine.readProfileRegistry(), registry);
    assert.deepEqual(readFileSync(key), keyBytes); assert.deepEqual(readFileSync(f.path), source);
  });
  it.each([false, true])("releases the Windows runtime and restarts after a busy backup %s", async busy => {
    await using f = await openProfile();
    using trace = traceBackup("runtime-start");
    const port = f.lifetime.port;
    f.admission.release(); f.machine.release();
    await initializeRegisteredPersonStores(f.workspace, f.lifetime, { primaryDisplay: null }, clock);
    const machine = acquireEntrypointAdmission(f.workspace, "exclusive", f.lifetime);
    const application = await composeDashboardApplication({ lifetimeLock: f.lifetime, admission: machine,
      isolation: rebuildRuntimeIsolation, repoRoot: process.cwd(), backendPortOverride: 0, frontendPortOverride: 0,
      env: {}, clock, preflightRunnerFactory: healthyRuntimePreflightRunners });
    const writer = busy ? nativeFs.openSync(f.path, "r+") : undefined;
    const warnings = vi.spyOn(process.stderr, "write");
    try {
      trace.phase("runtime-stop");
      await application.stop();
      if (busy) assert.equal(warnings.mock.calls.filter(([message]) => String(message).includes("Backup not made. A file is busy.")).length, 1);
    } finally {
      trace.warning = warnings.mock.calls.some(([message]) => /Backup not made|Backup could not be confirmed|Backup made/u.test(String(message)));
      warnings.mockRestore();
      if (writer !== undefined) nativeFs.closeSync(writer);
    }
    trace.phase("runtime-release");
    assert.throws(() => machine.assertLive());
    await assert.rejects(fetch(`http://127.0.0.1:${application.port}/api/v1/profile`));
    await f.lifetime.close();
    trace.phase("port-reacquire");
    const restarted = await RuntimeLifetimeLock.acquire(port);
    try {
      restarted.assertHeld();
      if (busy) {
        assert.deepEqual(readPendingShutdownBackup(f.workspace), new Set([profiles.profileId]));
        trace.phase("busy-replay");
        await initializeDashboard(f.workspace, () => restarted, async () => ({ primaryDisplay: null }));
        assert.equal(readPendingShutdownBackup(f.workspace), undefined);
      }
    } finally { await restarted.close(); }
    trace.phase("manifest");
    assert.ok(readdirSync(join(f.stateRoot, "backups", "authority")).some(name => name.endsWith(".shutdown.sqlite.manifest.json")));
  });
  it("refuses a readable public restore before payload capture and preserves UNKNOWN evidence", async () => {
    await using f = await openProfile();
    const database = AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "native-readable-restore" }, { clock, credentials: boundProfileCredentials(f.admission) });
    let operation: ReturnType<typeof f.admission.machine.acquireOfflineMaintenance> | undefined;
    let reads: ReturnType<typeof watchPayloadReads> | undefined;
    try {
      const unknown = parkUnknown(database, f.path, f.stateRoot);
      database.close();
      const candidate = await writeInspectedTestBackup(f, clock.now().toISOString());
      const restore = new OfflineAuthorityRestoreService(profileBrowserClosure, f.admission, {
        authorityPath: f.path, suspectDirectory: join(f.stateRoot, "backups", "suspects"), busyTimeoutMs: 250,
        processLockRoot: join(f.workspace, rebuildRuntimeIsolation.processLockRoot),
      }, async () => { assert.fail("Windows refusal must precede projection rebuild"); }, clock, undefined, boundProfileCredentials(f.admission));
      operation = f.admission.machine.acquireOfflineMaintenance();
      const before = workspaceSnapshot(f.workspace);
      reads = watchPayloadReads([...candidate.files, candidate.manifestPath, join(f.stateRoot, "credentials", "protected.json"),
        join(f.machine.stateRoot, "machine", "credential-keys", `${f.admission.profileBinding.profileId}.json`)]);
      await assert.rejects(restore.restore({ manifestPath: candidate.manifestPath }, operation), error => assertRefusal(error, "restore"));
      reads.assertUnread(); reads.close(); reads = undefined;
      assert.deepEqual(workspaceSnapshot(f.workspace), before);
      assert.equal(existsSync(join(f.stateRoot, "backups", "suspects")), false);
      assert.throws(() => operation?.assertAvailable());
      f.admission.assertLive(); f.lifetime.assertHeld();
      const reopened = AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "native-unknown-readback" },
        { clock, credentials: boundProfileCredentials(f.admission) });
      try {
        assert.deepEqual(reopened.authority.writeIntents.get(WRITE_INTENT_ATTEMPTING.writeIntentId), unknown.intent);
        assert.deepEqual(reopened.authority.runs.get(WRITE_INTENT_ATTEMPTING.runId), unknown.run);
      } finally { reopened.close(); }
    } finally { reads?.close(); database.close(); operation?.release(); }
  });
  it("requires offline custody to finish a valid Windows retirement with three newer keepers", async () => {
    await using f = await openProfile();
    const database = AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "native-pending-retirement" },
      { clock, credentials: boundProfileCredentials(f.admission) });
    let reads: ReturnType<typeof watchPayloadReads> | undefined;
    try {
      parkUnknown(database, f.path, f.stateRoot);
      database.close();
      const backups = [];
      for (let index = 0; index < 4; index++) backups.push(await writeInspectedTestBackup(f, new Date(clock.nowMs() - (4 - index) * 1000).toISOString()));
      const oldest = backups[0]; assert.ok(oldest);
      const marker = `${oldest.manifestPath}.retiring`;
      renameSync(oldest.manifestPath, marker);
      const before = workspaceSnapshot(f.workspace);
      reads = watchPayloadReads([marker, ...backups.flatMap(backup => [...backup.files, backup.manifestPath])]);
      await assert.rejects(resumeShutdownBackupRetirement(f.admission, clock), error => assertRefusal(error, "backup-retirement"));
      reads.assertUnread(); reads.close(); reads = undefined;
      assert.deepEqual(workspaceSnapshot(f.workspace), before);
      assert.equal(existsSync(marker), true); assert.equal(existsSync(oldest.path), true);
      f.admission.assertLive();
      f.lifetime.assertHeld();
      f.admission.release();
      f.machine.release();
      const sources = databaseFiles(f.stateRoot);
      await initializeRegisteredPersonStores(f.workspace, f.lifetime, { primaryDisplay: null }, clock);
      assert.deepEqual(databaseFiles(f.stateRoot), sources);
      assert.equal(existsSync(marker), false);
      for (const path of oldest.files) assert.equal(existsSync(path), false);
      for (const keeper of backups.slice(1)) {
        for (const path of [...keeper.files, keeper.manifestPath]) assert.ok(existsSync(path));
      }
    } finally { reads?.close(); database.close(); }
  });
  it("refuses a valid schema 19 startup upgrade before credential capture or backup publication", async () => {
    await using resources = new AsyncDisposableStack();
    const lifetime = await RuntimeLifetimeLock.acquire(0);
    resources.defer(() => lifetime.close());
    await using f = await openProfile(lifetime);
    const binding = f.admission.profileBinding, key = join(f.machine.stateRoot, "machine", "credential-keys", `${binding.profileId}.json`);
    let reads: ReturnType<typeof watchPayloadReads> | undefined;
    try {
      await f.closeController();
      assert.throws(() => f.admission.assertLive()); lifetime.assertHeld();
      const raw = new DatabaseSync(f.path);
      try {
        raw.exec("BEGIN EXCLUSIVE"); restoreSchema19RunSettlementFixture(raw); raw.exec("COMMIT");
        const observed = inspectOpenDatabase(raw, 19);
        assert.equal(observed.schemaVersion, 19); assert.equal(observed.installationId, binding.installationId); assert.equal(observed.profileId, binding.profileId);
      } finally { raw.close(); }
      const before = workspaceSnapshot(f.workspace);
      const bootLog = join(f.workspace, rebuildRuntimeIsolation.stateRoot, "logs", "boot.jsonl");
      const previous = readFileSync(bootLog);
      reads = watchPayloadReads([key, join(f.stateRoot, "credentials", "protected.json")]);
      await assert.rejects(upgradeRegisteredPersonStores(f.workspace, lifetime, { primaryDisplay: null }, clock), error => {
        assert.ok(error instanceof RegisteredPersonUpgradeRefusedError);
        return assertRefusal(error.cause, "schema-upgrade");
      });
      reads.assertUnread(); reads.close(); reads = undefined;
      const current = readFileSync(bootLog);
      assert.deepEqual(current.subarray(0, previous.length), previous);
      const { payload } = TimelineAppendSchema.parse(JSON.parse(current.toString("utf8", previous.length)));
      assert.equal(payload.kind, "debug");
      const { category, phase, area, reason } = payload.event;
      assert.deepEqual({ category, phase, area, reason }, { category: "boot", phase: "started", area: "profile-startup-upgrade", reason: "admission" });
      assert.deepEqual(workspaceSnapshot(f.workspace), { ...before, [relative(f.workspace, bootLog)]: createHash("sha256").update(current).digest("hex") });
      assert.equal(existsSync(join(f.stateRoot, "backups", "authority")), false);
      const machine = RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(f.workspace, lifetime);
      try { machine.assertLive(); } finally { machine.release(); }
      lifetime.assertHeld();
    } finally { reads?.close(); }
  });
  it("refuses a held profile layout migration before profile or credential capture", async () => {
    await using f = await openProfile();
    const profileId = f.admission.profileBinding.profileId;
    const operation = f.machine.machine.acquireOfflineMaintenance(); operation.consume();
    let reads: ReturnType<typeof watchPayloadReads> | undefined;
    try {
      const before = workspaceSnapshot(f.workspace);
      reads = watchPayloadReads([f.path, join(f.stateRoot, "credentials", "protected.json"),
        join(f.machine.stateRoot, "machine", "credential-keys", `${profileId}.json`)]);
      await assert.rejects(f.machine.upgrade.forStoppedProfileLayout({ browserClosure: profileBrowserClosure, profileId, restore: operation, clock, hostFacts: { primaryDisplay: null } }),
        error => assertRefusal(error, "layout-migration"));
      reads.assertUnread(); reads.close(); reads = undefined;
      assert.deepEqual(workspaceSnapshot(f.workspace), before);
      operation.assertHeld(); assert.throws(() => operation.assertAvailable()); f.machine.assertLive(); f.lifetime.assertHeld();
    } finally { reads?.close(); operation.release(); }
  });
});
