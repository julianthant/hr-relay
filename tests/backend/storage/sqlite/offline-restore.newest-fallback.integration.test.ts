import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { OfflineAuthorityRestoreService } from "../../../../src/backend/storage/sqlite/offline-restore.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function flipLastByte(path: string): void {
  const bytes = readFileSync(path);
  bytes.writeUInt8(bytes.readUInt8(bytes.length - 1) ^ 1, bytes.length - 1);
  writeFileSync(path, bytes);
}

async function twoBackups() {
  const bound = await createBoundProfileFixture();
  const clock = manualClock(new Date("2026-11-16T09:00:00.000Z")), credentials = boundProfileCredentials(bound.admission);
  const database = AuthorityDatabase.open(bound.admission, { path: bound.path, busyTimeoutMs: 250, migrationOwner: "restore-newest-fallback" },
    clock, undefined, undefined, undefined, credentials);
  cleanups.push(async () => { database.close(); await bound.close(); });
  const directory = join(bound.stateRoot, "backups", "authority");
  let occurrence = 0;
  const backupAfterChange = async () => {
    const at = clock.now().toISOString();
    database.withAuthorityTransaction(repositories => repositories.notificationHealth.put({ concern: "disk-space", active: true, occurrence: ++occurrence, samples: [], observedAt: at, createdAt: at }));
    const backup = await new AuthorityBackupService(bound.admission, database.backup, { directory, purpose: "clean-shutdown" }, clock)
      .request({ trigger: "graceful-drain", requiredGeneration: database.getMeta().authorityGeneration });
    const manifest = backup.manifests[0];
    if (manifest === undefined) throw new Error("backup-not-taken");
    clock.advanceWall(60_000);
    return manifest.backupFileName;
  };
  const older = await backupAfterChange(), newer = await backupAfterChange();
  database.close();
  const restore = new OfflineAuthorityRestoreService(profileBrowserClosure, bound.admission, { authorityPath: bound.path, suspectDirectory: join(bound.stateRoot, "backups", "suspects"),
    busyTimeoutMs: 250, processLockRoot: join(bound.workspace, rebuildRuntimeIsolation.processLockRoot) }, async () => undefined, clock, undefined, credentials);
  const restoreNewest = async () => (await restore.restoreNewest(bound.admission.machine.acquireOfflineMaintenance())).backupFileName;
  return { older, newer, path: (name: string) => join(directory, name), restoreNewest };
}

describe("automatic repair when the newest backup fails its content check", () => {
  it("restores the next most recent backup that verifies", async () => {
    const { older, newer, path, restoreNewest } = await twoBackups();
    flipLastByte(path(newer));
    expect(await restoreNewest()).toBe(older);
  });

  it("fails only when no retained backup verifies", async () => {
    const { older, newer, path, restoreNewest } = await twoBackups();
    flipLastByte(path(newer));
    flipLastByte(path(older));
    await expect(restoreNewest()).rejects.toThrow(/automatic-repair-verified-backup-missing/u);
  });
});
