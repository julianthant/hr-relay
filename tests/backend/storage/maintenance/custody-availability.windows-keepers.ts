import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { constants, copyFileSync, existsSync, lstatSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";
import { withStoppedMachineStorage } from "../../../../src/backend/app/composition/storage-compose.js";
import { retainCleanShutdownBackups } from "../../../../src/backend/storage/maintenance/clean-shutdown-backups.js";
import * as custody from "../../../../src/backend/storage/maintenance/windows-backup-custody.js";
import { createPrivateDirectory, writePrivateStage } from "../../../../src/backend/storage/private-path.js";
import { inspectOpenDatabase } from "../../../../src/backend/storage/sqlite/backup-inspection.js";
import { readStoppedBackupMembership } from "../../../../src/backend/storage/sqlite/backup-manifests.js";
import { verifiedBackupFiles, verifyBackupManifestAtPath, verifyStoppedBackupManifestAtPath } from "../../../../src/backend/storage/sqlite/backup-service.js";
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
export async function writeInspectedTestBackup(f: WindowsProfileCopy, createdAt: string) {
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
  assert.deepEqual(verified.manifest, manifest);
  assert.equal(verified.backupPath, path);
  return { path, manifestPath, verified, files: verifiedBackupFiles(verified) };
}

export async function checkKeeperSidecar(f: WindowsProfileCopy, clock: Clock, scenario: string) {
  const backups: Awaited<ReturnType<typeof writeInspectedTestBackup>>[] = [];
  for (let index = 0; index < 4; index++) backups.push(await writeInspectedTestBackup(f, new Date(clock.nowMs() - (4 - index) * 1000).toISOString()));
  const [oldest, keeper, , fresh] = backups;
  assert.ok(oldest && keeper && fresh);
  const marker = oldest.manifestPath + ".retiring";
  const late = scenario === "late journal";
  const sidecar = keeper.path + (late || scenario === "directory" ? "-journal" : scenario);
  const profileId = f.admission.profileBinding.profileId;
  f.admission.release();
  f.machine.release();
  await withStoppedMachineStorage(f.workspace, f.lifetime, (machine, owned) => custody.withWindowsBackupCustody(machine, profileId, async () => {
    const admission = machine.profiles.admitStoppedProfileRepair(profileId, machine.machine.maintenanceOperation());
    owned.push(admission);
    const verify = custody.verifyWindowsBackup;
    const spy = vi.spyOn(custody, "verifyWindowsBackup").mockImplementation(() => {
      verify();
      if (late && existsSync(marker)) writePrivateStage(sidecar, Buffer.alloc(0));
    });
    try {
      if (scenario === "directory") createPrivateDirectory(sidecar, { mode: 0o700 });
      else if (!late) writePrivateStage(sidecar, Buffer.alloc(0));
      const refusal = /windows-backup-stage-changed/u;
      await assert.rejects(retainCleanShutdownBackups(admission, clock, fresh.verified), refusal);
      assert.equal(existsSync(marker), late);
      assert.equal(existsSync(oldest.manifestPath), !late);
      for (const backup of backups) {
        for (const path of backup.files) assert.ok(existsSync(path));
        if (backup !== oldest) assert.ok(existsSync(backup.manifestPath));
      }
      assert.throws(() => readStoppedBackupMembership(admission, keeper.manifestPath), refusal);
      assert.throws(() => verifyStoppedBackupManifestAtPath(admission, keeper.manifestPath), refusal);
      await assert.rejects(verifyBackupManifestAtPath(admission, keeper.manifestPath), refusal);
      const entry = lstatSync(sidecar);
      if (scenario === "directory") assert.ok(entry.isDirectory());
      else assert.equal(entry.size, 0);
    } finally { spy.mockRestore(); }
  }));
}
