import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withStoppedMachineStorage } from "../../../../src/backend/app/composition/storage-compose.js";
import { retainCleanShutdownBackups } from "../../../../src/backend/storage/maintenance/clean-shutdown-backups.js";
import { windowsAttempt } from "../../../../src/backend/storage/maintenance/windows-backup-attempt.js";
import { reconcileWindowsBackups, withWindowsBackupCustody } from "../../../../src/backend/storage/maintenance/windows-backup-custody.js";
import { createPrivateDirectory } from "../../../../src/backend/storage/private-path.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { boundProfileCredentials } from "../../../support/helpers/admission-fixture.js";
import { backupCounts, parseCurrentBackupManifest } from "../../../../src/backend/storage/sqlite/backup-manifests.js";
import { parseBackupManifestFile, verifyBackupManifestAtPath } from "../../../../src/backend/storage/sqlite/backup-service.js";
import type { Clock } from "../../../../src/rules/time/clock.js";
import type { WindowsProfileCopy } from "../../../support/helpers/windows-profile-template.js";
import { writeInspectedTestBackup } from "./custody-availability.windows-keepers.js";

function stageMigration(directory: string, copy: ReadonlyMap<string, Buffer>, stop: string) {
  const name = [...copy.keys()].find(key => key.endsWith(".shutdown.sqlite"));
  assert.ok(name);
  const bytes = copy.get(name + ".manifest.json");
  assert.ok(bytes);
  const manifest = parseCurrentBackupManifest(JSON.parse(bytes.toString("utf8")));
  const token = randomUUID(), prefix = join(directory, ".authority-" + token);
  const backupFileName = name.replace(/[a-f0-9-]{36}\.shutdown\.sqlite$/u, token + ".sqlite");
  assert.match(backupFileName, /^authority-g\d+-\d{17}-[a-f0-9-]{36}\.sqlite$/u);
  const state = join(directory, backupFileName), root = prefix + ".logs.tmp";
  createPrivateDirectory(root, { recursive: true, mode: 0o700 });
  const attempt = windowsAttempt(root, new Map());
  const members = [["sqlite.tmp", "state.sqlite.tmp", ""], ["timeline.db", "timeline.db", ".timeline.db"], ["dashboard.db", "dashboard.db", ".dashboard.db"]] as const;
  for (const [kind, file, suffix] of members) {
    const data = copy.get(name + suffix);
    assert.ok(data);
    attempt.create(join(root, file), kind);
    writeFileSync(join(root, file), data);
  }
  const result = { state, prefix, final: state + ".manifest.json", stage: prefix + ".manifest.json.tmp" };
  for (const [kind, file, suffix] of members) {
    renameSync(join(root, file), state + suffix);
    if (stop === kind) return result;
  }
  rmdirSync(root);
  attempt.create(result.stage, "manifest.json.tmp", JSON.stringify({ ...manifest, backupFileName }));
  if (stop !== "staged") renameSync(result.stage, result.final);
  if (stop === "completed") attempt.finish();
  return result;
}

export async function checkMigrationPublication(f: WindowsProfileCopy, clock: Clock, copy: ReadonlyMap<string, Buffer>, stop: string) {
  const directory = join(f.stateRoot, "backups", "authority");
  if (stop === "completed") AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "native-migration-retention" },
    { clock, credentials: boundProfileCredentials(f.admission) }).close();
  const { prefix, state, final, stage } = stageMigration(directory, copy, stop);
  const note = prefix + ".attempt", original = readFileSync(f.path);
  const completed = stop === "completed", written = stop === "published" || stop === "staged";
  const shutdown: Awaited<ReturnType<typeof writeInspectedTestBackup>>[] = [];
  if (completed) {
    await verifyBackupManifestAtPath(f.admission, final);
    for (let n = 4; n > 0; n--) shutdown.push(await writeInspectedTestBackup(f, new Date(clock.nowMs() - n * 1000).toISOString()));
  } else {
    assert.equal(backupCounts(final), false);
    if (stop === "published") {
      assert.throws(() => parseBackupManifestFile(final), /windows-backup-pending/u);
      await assert.rejects(verifyBackupManifestAtPath(f.admission, final), /windows-backup-pending/u);
    }
  }
  const profileId = f.admission.profileBinding.profileId;
  f.admission.release();
  f.machine.release();
  await withStoppedMachineStorage(f.workspace, f.lifetime, (machine, owned) => withWindowsBackupCustody(machine, profileId, async () => {
    const operation = machine.machine.maintenanceOperation();
    const held = () => machine.machine.assertOfflineMaintenance(operation);
    assert.equal(reconcileWindowsBackups(directory, held), written ? 1 : 0);
    if (completed) {
      const admission = machine.profiles.admitStoppedProfileRepair(profileId, operation);
      owned.push(admission);
      await retainCleanShutdownBackups(admission, clock, shutdown[3].verified);
      assert.equal(existsSync(shutdown[0].manifestPath), false);
      assert.equal(backupCounts(final), true);
      await verifyBackupManifestAtPath(admission, final);
    }
  }));
  assert.equal(existsSync(note), !completed && !written);
  assert.equal(existsSync(prefix + ".reported"), !completed && !written);
  assert.equal(existsSync(final), completed);
  assert.equal(existsSync(stage), written);
  assert.ok(existsSync(state));
  assert.deepEqual(readFileSync(f.path), original);
}
