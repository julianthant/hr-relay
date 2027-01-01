import { afterEach, describe, expect, it, vi } from "vitest";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { startLogWriter } from "../../../../src/backend/storage/events/log-writer.js";
import { createSessionBackups } from "../../../../src/backend/storage/maintenance/session-backups.js";
import * as stoppedInventory from "../../../../src/backend/storage/sqlite/authority-database/stopped-inventory-reads.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { backupLogPaths, verifyBackupManifestAtPath } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { join } from "node:path";
import { appendFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function sessionBackupFixture() {
  const bound = await createBoundProfileFixture();
  const clock = manualClock(new Date("2026-11-16T09:00:00.000Z"));
  const database = AuthorityDatabase.open(bound.admission, { path: bound.path, busyTimeoutMs: 250, migrationOwner: "upgrade-inventory" },
    { clock, credentials: boundProfileCredentials(bound.admission) });
  const writer = startLogWriter({ statePath: bound.path, root: bound.stateRoot, onFault: () => {} });
  await writer.ready;
  let writerClosed = false;
  const closeWriter = async () => { if (!writerClosed) { writerClosed = true; await writer.close(); } };
  cleanups.push(async () => { await closeWriter(); database.close(); await bound.close(); });
  const directory = join(bound.stateRoot, "backups", "authority");
  const sessionBackups = createSessionBackups({ admission: bound.admission, database, clock, directory });
  const finishBackup = async () => {
    sessionBackups.requestCancellation();
    await sessionBackups.awaitCancellation();
    await closeWriter();
  };
  const admit = async () => {
    const operation = bound.machine.machine.acquireOfflineMaintenance();
    operation.consume();
    try {
      const owner = await bound.machine.upgrade.forStartupProfileUpgrade({ browserClosure: profileBrowserClosure,
        profileId: bound.admission.profileBinding.profileId, restore: operation, clock, hostFacts: { primaryDisplay: null } });
      owner.release();
    } finally { operation.release(); }
  };
  return { bound, admit, database, directory, finishBackup, sessionBackups };
}

async function retainedSessionBackup() {
  const { bound, admit, database, directory, finishBackup, sessionBackups } = await sessionBackupFixture();
  try {
    expect(await sessionBackups.check()).toBe("taken");
  } finally { await finishBackup(); }
  const names = readdirSync(directory).sort();
  const backup = names.find(name => name.endsWith(".session.sqlite"));
  expect(backup).toBeDefined();
  expect(names).toEqual([backup, `${backup}.manifest.json`, ...backupLogPaths(String(backup))].sort());
  database.close();
  const path = join(directory, String(backup));
  return { bound, admit, path, manifestPath: `${path}.manifest.json` };
}

describe("stopped upgrade admission with an in-session backup", () => {
  it("inventories a retained session backup", async () => {
    const { admit, database, directory, finishBackup, sessionBackups } = await sessionBackupFixture();
    try {
      expect(await sessionBackups.check()).toBe("taken");
    } finally { await finishBackup(); }
    const names = readdirSync(directory).sort();
    const backup = names.find(name => name.endsWith(".session.sqlite"));
    expect(backup).toBeDefined();
    expect(names).toEqual([backup, `${backup}.manifest.json`, ...backupLogPaths(String(backup))].sort());
    database.close();
    await admit();
  });

  it("admits by manifest membership without re-reading retained backup content, which is still verified on use", async () => {
    const { bound, admit, path, manifestPath } = await retainedSessionBackup();
    const bytes = readFileSync(path);
    bytes.writeUInt8(bytes.readUInt8(bytes.length - 1) ^ 1, bytes.length - 1);
    writeFileSync(path, bytes);
    await admit();
    await expect(verifyBackupManifestAtPath(bound.admission, manifestPath)).rejects.toThrow(/checksum does not match/u);
  });

  it("reads the store's maintenance facts once while admitting", async () => {
    const { admit } = await retainedSessionBackup();
    const reads = vi.spyOn(stoppedInventory, "stoppedReadProfileMaintenanceInventory");
    try {
      await admit();
      expect(reads).toHaveBeenCalledTimes(1);
    } finally { reads.mockRestore(); }
  });

  it("refuses admission when a retained backup's size differs from its manifest", async () => {
    const { admit, path } = await retainedSessionBackup();
    appendFileSync(path, Buffer.alloc(1));
    await expect(admit()).rejects.toThrow(/profile-maintenance-backup-identity-invalid/u);
  });
});
