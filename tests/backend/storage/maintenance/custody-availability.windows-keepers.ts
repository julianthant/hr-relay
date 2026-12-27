import { checkNativeMove, displace } from "./custody-availability.windows-publication.js";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { constants, copyFileSync, existsSync, linkSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";
import * as handles from "../../../../src/backend/storage/windows-backup-handles.js";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { withStoppedMachineStorage } from "../../../../src/backend/app/composition/storage-compose.js";
import { retainCleanShutdownBackups } from "../../../../src/backend/storage/maintenance/clean-shutdown-backups.js";
import { createSessionBackups } from "../../../../src/backend/storage/maintenance/session-backups.js";
import { backupRegisteredPeopleAtCleanShutdown } from "../../../../src/backend/app/composition/shutdown-backup.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { boundProfileCredentials } from "../../../support/helpers/admission-fixture.js";
import * as custody from "../../../../src/backend/storage/maintenance/windows-backup-custody.js";
import { createPrivateDirectory, writePrivateStage } from "../../../../src/backend/storage/private-path.js";
import { inspectOpenDatabase } from "../../../../src/backend/storage/sqlite/backup-inspection.js";
import { readStoppedBackupMembership, shutdownManifestToken } from "../../../../src/backend/storage/sqlite/backup-manifests.js";
import { parseBackupManifestFile, verifiedBackupFiles, verifyBackupManifestAtPath, verifyStoppedBackupManifestAtPath } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { authoritySourceDatabaseIdentity } from "../../../../src/backend/storage/sqlite/database-identity.js";
import { AuthorityBackupManifestSchema } from "../../../../src/backend/storage/sqlite/recovery-contracts.js";
import type { Clock } from "../../../../src/rules/time/clock.js";
import type { WindowsProfileCopy } from "../../../support/helpers/windows-profile-template.js";

function copyBackupLog(root: string, backup: string, name: "timeline" | "dashboard") {
  const source = join(root, `${name}.db`), target = `${backup}.${name}.db`;
  assert.equal(lstatSync(`${source}-wal`, { throwIfNoEntry: false })?.size ?? 0, 0);
  copyFileSync(source, target, constants.COPYFILE_EXCL);
  const bytes = readFileSync(target);
  return { byteSize: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}
export async function writeInspectedTestBackup(f: WindowsProfileCopy, createdAt: string, purpose = "shutdown") {
  assert.equal(existsSync(`${f.path}-wal`), false, "close the owned SQLite writer before copying test bytes");
  assert.equal(existsSync(`${f.path}-shm`), false);
  const binding = f.admission.profileBinding, directory = join(f.stateRoot, "backups", "authority");
  createPrivateDirectory(directory, { recursive: true, mode: 0o700 });
  const stagedPath = join(directory, `.native-test-${randomUUID()}.sqlite`);
  copyFileSync(f.path, stagedPath, constants.COPYFILE_EXCL);
  const raw = new DatabaseSync(stagedPath, { readOnly: true });
  let observed: ReturnType<typeof inspectOpenDatabase>;
  try { observed = inspectOpenDatabase(raw); } finally { raw.close(); }
  assert.equal(observed.installationId, binding.installationId);
  assert.equal(observed.profileId, binding.profileId);
  const backupFileName = purpose === "bak" ? "snapshot.bak" : `authority-g${observed.authorityGeneration}-${Date.parse(createdAt)}-${randomUUID()}.${purpose}.sqlite`, path = join(directory, backupFileName);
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
  assert.deepEqual(verified.manifest, manifest);
  assert.equal(verified.backupPath, path);
  return { path, manifestPath, verified, files: verifiedBackupFiles(verified) };
}

type TestBackup = Awaited<ReturnType<typeof writeInspectedTestBackup>>;

function assertKept(backups: TestBackup[], missing?: string) {
  for (const backup of backups) {
    assert.ok(existsSync(backup.manifestPath));
    for (const path of backup.files) assert.equal(existsSync(path), path !== missing);
  }
}

async function replay(f: WindowsProfileCopy, clock: Clock, backups: TestBackup[], oldest: TestBackup) {
  const marker = oldest.manifestPath + ".retiring";
  renameSync(oldest.manifestPath, marker);
  const log = oldest.path + ".timeline.db";
  rmSync(log);
  writePrivateStage(log + "-journal", Buffer.alloc(0));
  const reopen = () => initializeRegisteredPersonStores(f.workspace, f.lifetime, { primaryDisplay: null }, clock);
  await reopen();
  assert.ok(existsSync(marker));
  assert.ok(existsSync(oldest.path));
  assert.ok(existsSync(oldest.path + ".dashboard.db"));
  assertKept(backups.slice(1));
  rmSync(log + "-journal");
  await reopen();
  assert.equal(existsSync(marker), false);
  for (const path of oldest.files) assert.equal(existsSync(path), false);
  assertKept(backups.slice(1));
}

async function checkSidecar(admission: WindowsProfileCopy["admission"], keeper: TestBackup, scenario: string, sidecar: string) {
  const refusal = /windows-backup-stage-changed/u;
  if (scenario === "late victim journal") return assert.equal(lstatSync(sidecar).size, 0);
  assert.throws(() => readStoppedBackupMembership(admission, keeper.manifestPath), refusal);
  assert.throws(() => verifyStoppedBackupManifestAtPath(admission, keeper.manifestPath), refusal);
  await assert.rejects(verifyBackupManifestAtPath(admission, keeper.manifestPath), refusal);
  const entry = lstatSync(sidecar);
  if (scenario === "directory") assert.ok(entry.isDirectory());
  else assert.equal(entry.size, 0);
}

export async function checkKeeperSidecar(f: WindowsProfileCopy, clock: Clock, scenario: string) {
  const backups: TestBackup[] = [];
  for (let index = 0; index < 4; index++) backups.push(await writeInspectedTestBackup(f, new Date(clock.nowMs() - (4 - index) * 1000).toISOString()));
  const [oldest, keeper, , fresh] = backups;
  assert.ok(oldest && keeper && fresh);
  const marker = oldest.manifestPath + ".retiring";
  const member = scenario === "missing state" ? fresh.path : scenario === "replaced log" ? keeper.path + ".timeline.db" : undefined;
  const late = scenario.startsWith("late");
  const sidecar = scenario === "late victim journal" ? oldest.path + ".timeline.db-journal" : keeper.path + (late || scenario === "directory" ? "-journal" : scenario);
  const profileId = f.admission.profileBinding.profileId;
  f.admission.release();
  f.machine.release();
  if (scenario === "replay") return replay(f, clock, backups, oldest);
  await withStoppedMachineStorage(f.workspace, f.lifetime, (machine, owned) => custody.withWindowsBackupCustody(machine, profileId, async () => {
    const admission = machine.profiles.admitStoppedProfileRepair(profileId, machine.machine.maintenanceOperation());
    owned.push(admission);
    const verify = custody.verifyWindowsBackup;
    const spy = vi.spyOn(custody, "verifyWindowsBackup").mockImplementation(() => {
      verify();
      if (member && !existsSync(member + ".held")) displace(member, scenario === "replaced log");
      if (late && existsSync(marker)) writePrivateStage(sidecar, Buffer.alloc(0));
    });
    try {
      if (scenario === "directory") createPrivateDirectory(sidecar, { mode: 0o700 });
      else if (!late && !member) writePrivateStage(sidecar, Buffer.alloc(0));
      if (member) {
        await assert.rejects(retainCleanShutdownBackups(admission, clock, fresh.verified),
          scenario === "missing state" ? { code: "ENOENT" } : /shutdown-backup-retirement-changed/u);
        assert.ok(existsSync(member + ".held"));
        assert.equal(existsSync(marker), false);
        assertKept(backups, scenario === "missing state" ? member : undefined);
        return;
      }
      const refusal = /windows-backup-stage-changed/u;
      await assert.rejects(retainCleanShutdownBackups(admission, clock, fresh.verified), refusal);
      assert.equal(existsSync(marker), late);
      assert.equal(existsSync(oldest.manifestPath), !late);
      for (const backup of backups) {
        for (const path of backup.files) assert.ok(existsSync(path));
        if (backup !== oldest) assert.ok(existsSync(backup.manifestPath));
      }
      await checkSidecar(admission, keeper, scenario, sidecar);
    } finally { spy.mockRestore(); }
  }));
}

async function checkVictim(scheduler: ReturnType<typeof createSessionBackups>, scenario: string, older: TestBackup, newest: TestBackup) {
  const log = older.path + ".timeline.db";
  const native = handles.loadCustodyNative();
  const spy = vi.spyOn(handles, "loadCustodyNative").mockReturnValue({ ...native, removeBackup(path, id, directory) {
    if (scenario === "victim substitution") displace(path, true);
    native.removeBackup(path, id, directory);
  } });
  try {
    if (scenario === "victim link") linkSync(log, log + ".held");
    if (scenario === "victim directory") {
      displace(log, false);
      createPrivateDirectory(log, { mode: 0o700 });
    }
    if (scenario === "victim orphan") displace(older.manifestPath, false);
    assert.equal(await scheduler.check(), "failed");
    assertKept([newest]);
    for (const path of older.files) assert.ok(existsSync(path));
    if (scenario !== "victim orphan") assert.ok(existsSync(older.manifestPath));
    if (scenario === "victim substitution") assert.deepEqual(readFileSync(older.manifestPath), readFileSync(older.manifestPath + ".held"));
  } finally { spy.mockRestore(); }
}

async function primeScheduler(scheduler: ReturnType<typeof createSessionBackups>, scenario: string, victim: TestBackup) {
  if (scenario === "cached bak") {
    const copies = victim.files.map(path => ({ path, bytes: readFileSync(path) }));
    assert.equal(await scheduler.check(), "recent");
    assert.equal(existsSync(victim.manifestPath), false);
    writePrivateStage(victim.manifestPath, Buffer.from(JSON.stringify(victim.verified.manifest)));
    for (const copy of copies) writePrivateStage(copy.path, copy.bytes);
  }
  if (scenario === "cached shutdown") assert.equal(await scheduler.check(), "recent");
}

async function sessionCopies(f: WindowsProfileCopy, clock: Clock, scenario: string) {
  const options = { path: f.path, busyTimeoutMs: 250, migrationOwner: "native-session-keeper" };
  const services = { clock, credentials: boundProfileCredentials(f.admission) };
  AuthorityDatabase.open(f.admission, options, services).close();
  const at = (age: number) => new Date(clock.nowMs() - age).toISOString();
  const shutdown = scenario.includes("shutdown");
  const age = scenario.startsWith("unchanged") ? 7_200_000 : 1000;
  const newest = await writeInspectedTestBackup(f, at(age), scenario.endsWith("bak") ? "bak" : shutdown ? "shutdown" : "session");
  const older = await writeInspectedTestBackup(f, at(age + 1000), "session");
  const victim = scenario.endsWith("bak") ? await writeInspectedTestBackup(f, at(age + 2000), "session") : older;
  return { options, services, newest, older, victim, shutdown };
}

export async function checkSessionKeeper(f: WindowsProfileCopy, clock: Clock, scenario: string) {
  const { options, services, newest, older, victim, shutdown } = await sessionCopies(f, clock, scenario);
  const directory = join(f.stateRoot, "backups", "authority");
  const journal = (scenario.endsWith("older session") ? older : newest).path + "-journal";
  const changed = scenario.endsWith("replacement") || scenario.endsWith("removal");
  let calls = 0;
  const observed = { ...clock, nowMs() {
    if (++calls === 3 && scenario.startsWith("late")) {
      if (changed) displace(newest.path, scenario.endsWith("replacement"));
      else writePrivateStage(journal, Buffer.alloc(0));
    }
    return clock.nowMs();
  } };
  using database = AuthorityDatabase.open(f.admission, options, services);
  const scheduler = createSessionBackups({ admission: f.admission, database, clock: observed, directory });
  if (scenario.startsWith("victim")) return await checkVictim(scheduler, scenario, older, newest);
  if (scenario === "cached session") {
    assert.equal(await scheduler.check(), "recent");
    assert.equal(existsSync(older.manifestPath), false);
    writePrivateStage(journal, Buffer.alloc(0));
    assert.equal(await scheduler.check(), "failed");
    assertKept([newest]);
    assert.equal(lstatSync(journal).size, 0);
    return;
  }
  await primeScheduler(scheduler, scenario, victim);
  if (!scenario.startsWith("late")) writePrivateStage(journal, Buffer.alloc(0));
  assert.equal(await scheduler.check(), "failed");
  if (changed) {
    if (scenario.endsWith("replacement")) rmSync(newest.path);
    renameSync(newest.path + ".held", newest.path);
  } else {
    assert.equal(lstatSync(journal).size, 0);
    rmSync(journal);
  }
  assertKept([older, newest, victim]);
  assert.equal(await scheduler.check(), scenario.startsWith("unchanged") ? "unchanged" : "recent");
  assert.equal(existsSync(older.manifestPath), shutdown || scenario.endsWith("bak"));
}

export async function checkPublishedMember(f: WindowsProfileCopy, clock: Clock, scenario: string) {
  f.admission.release();
  f.machine.release();
  const directory = join(f.stateRoot, "backups", "authority");
  const before = scenario.startsWith("before"), replace = scenario.includes("replace");
  const suffix = scenario.includes("timeline") ? ".timeline.db" : scenario.includes("dashboard") ? ".dashboard.db" : "";
  if (scenario.startsWith("native")) return checkNativeMove(f, clock, suffix, !scenario.includes("remove"));
  const journal = scenario.endsWith("journal");
  const disturb = (path: string) => {
    if (journal) writePrivateStage(path + "-journal", Buffer.alloc(0));
    else displace(path, replace);
  };
  const factory = custody.backupPublication;
  let member = "", manifest = "";
  const spy = vi.spyOn(custody, "backupPublication").mockImplementation(() => {
    const files = factory();
    return { ...files, publish(stage, path) {
      if (!path.endsWith(".manifest.json")) return files.publish(stage, path);
      manifest = path;
      member = path.slice(0, -".manifest.json".length) + suffix;
      if (before) disturb(member);
      files.publish(stage, path);
      if (!before) disturb(member);
    } };
  });
  try {
    await assert.rejects(backupRegisteredPeopleAtCleanShutdown(f.workspace, f.lifetime, clock), { name: "AutomaticShutdownBackupError" });
    assert.ok(member);
    if (journal) assert.equal(lstatSync(member + "-journal").size, 0);
    else {
      assert.ok(existsSync(member + ".held"));
      assert.equal(existsSync(member), replace);
    }
    assert.equal(existsSync(manifest), !before);
    if (!before || !journal) assert.equal(readdirSync(directory).filter(name => name.endsWith(".attempt")).length, 1);
    if (!before) assert.throws(() => parseBackupManifestFile(manifest), /windows-backup-pending/u);
    if (replace) assert.deepEqual(readFileSync(member), readFileSync(member + ".held"));
  } finally { spy.mockRestore(); }
  if (before) return;
  if (replace) assert.notEqual(lstatSync(member, { bigint: true }).ino, lstatSync(member + ".held", { bigint: true }).ino);
  rmSync(member + (journal ? "-journal" : ".held"));
  await replayPublication(f, clock, manifest, { healthy: journal, missing: replace || journal ? undefined : member });
}

async function replayPublication(f: WindowsProfileCopy, clock: Clock, manifest: string, change: { healthy: boolean; missing: string | undefined }) {
  const state = manifest.slice(0, -".manifest.json".length);
  const prefix = join(dirname(state), ".authority-" + shutdownManifestToken(manifest));
  const note = prefix + ".attempt", stage = prefix + ".manifest.json.tmp";
  const proof = (path: string) => {
    const { dev, ino, nlink } = lstatSync(path, { bigint: true });
    assert.equal(nlink, 1n);
    return { dev, ino, bytes: readFileSync(path) };
  };
  const paths = [state, state + ".timeline.db", state + ".dashboard.db"].filter(path => path !== change.missing);
  const expected = new Map(paths.map(path => [path, proof(path)]));
  expected.set(stage, proof(manifest));
  if (!change.healthy) expected.set(note, proof(note));
  using warnings = vi.spyOn(process.stderr, "write");
  await initializeRegisteredPersonStores(f.workspace, f.lifetime, { primaryDisplay: null }, clock);
  assert.equal(warnings.mock.calls.filter(([message]) => String(message).includes("An unfinished backup file could not be identified.")).length, Number(!change.healthy));
  const extra = change.healthy ? [] : [prefix + ".reported"];
  assert.deepEqual(readdirSync(dirname(state)).map(name => join(dirname(state), name)).sort(), [...expected.keys(), ...extra].sort());
  for (const [path, identity] of expected) assert.deepEqual(proof(path), identity);
  if (!change.healthy) assert.equal(readFileSync(prefix + ".reported").length, 0);
}
