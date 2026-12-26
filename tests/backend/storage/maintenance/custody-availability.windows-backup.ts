import assert from "node:assert/strict";
import fs, { existsSync, readdirSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { vi } from "vitest";
import { initializeDashboard } from "../../../../src/backend/app/bootstrap/secure-env-bootstrap.js";
import { backupNotedPeopleAtCleanShutdown, backupRegisteredPeopleAtCleanShutdown } from "../../../../src/backend/app/composition/shutdown-backup.js";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import * as retention from "../../../../src/backend/storage/maintenance/clean-shutdown-backups.js";
import { readPendingShutdownBackup, writePendingShutdownBackup } from "../../../../src/backend/storage/maintenance/shutdown-backup-launch.js";
import { writePrivateStage } from "../../../../src/backend/storage/private-path.js";
import { hasUnprovedSourceClosure } from "../../../../src/backend/storage/source-closure.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { testProcessImport } from "../../../support/compiled-process.js";
import { credentialKeychainTestEnvironment } from "../../../support/helpers/credential-keychain-fake.js";
import { captureNode } from "../../../support/helpers/owned-child.js";

type Profile = {
  workspace: string;
  stateRoot: string;
  lifetime: RuntimeLifetimeLock;
  admission: { release(): void };
  machine: { release(): void };
  closeController(): Promise<void>;
};
const clock = manualClock(new Date("2026-11-04T02:00:00.000Z"));

export async function crashBackup(workspace: string, directory: string, point: "copy" | "move") {
  const child = captureNode(["--import", testProcessImport(), "--input-type=module", "-e", `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { RuntimeLifetimeLock } from "./src/backend/storage/admission/lifetime-lock.ts";
    import { backupRegisteredPeopleAtCleanShutdown } from "./src/backend/app/composition/shutdown-backup.ts";
    const chmod = fs.chmodSync;
    const list = fs.readdirSync;
    fs.chmodSync = (file, mode) => {
      if (process.argv[3] === "copy" && String(file).endsWith(".sqlite.tmp")) process.exit(73);
      return chmod(file, mode);
    };
    fs.readdirSync = (...args) => {
      if (process.argv[3] === "move" && list(process.argv[2]).some(name => name.endsWith(".manifest.json.pending"))) process.exit(73);
      return list(...args);
    };
    syncBuiltinESMExports();
    const lock = await RuntimeLifetimeLock.acquire(0);
    try { await backupRegisteredPeopleAtCleanShutdown(process.argv[1], lock); }
    finally { await lock.close(); }
  `, workspace, directory, point], { env: credentialKeychainTestEnvironment(process.env), timeoutMs: 60_000 });
  await assert.rejects(child, { code: 73 });
}

export async function checkInterruptedBackup(f: Profile, id: string, scenario: "move" | "torn" | "missing") {
  f.admission.release();
  f.machine.release();
  await backupRegisteredPeopleAtCleanShutdown(f.workspace, f.lifetime, clock);
  await f.closeController();
  const directory = join(f.stateRoot, "backups", "authority");
  const manifests = () => readdirSync(directory).filter(name => name.endsWith(".manifest.json"));
  const previous = manifests();
  assert.equal(previous.length, 1);
  const bytes = readFileSync(join(directory, previous[0]));
  if (scenario === "move") writePendingShutdownBackup(f.workspace, [id]);
  await crashBackup(f.workspace, directory, scenario === "move" ? "move" : "copy");
  const stage = readdirSync(directory).find(name => name.endsWith(scenario === "move" ? ".manifest.json.pending" : ".logs.tmp"));
  assert.ok(stage);
  const broken = join(directory, ".authority-00000000-0000-4000-8000-000000000000");
  if (scenario === "torn") writePrivateStage(broken + ".attempt", Buffer.from("{"));
  if (scenario !== "move") writePrivateStage(broken + ".sqlite.tmp", Buffer.from("keep"));
  const warnings = vi.spyOn(process.stderr, "write");
  const restart = async () => {
    const lifetime = await RuntimeLifetimeLock.acquire(0);
    try {
      await initializeRegisteredPersonStores(f.workspace, lifetime, { primaryDisplay: null }, clock);
      assert.deepEqual(manifests(), previous);
      assert.deepEqual(readFileSync(join(directory, previous[0])), bytes);
      assert.equal(existsSync(join(directory, stage)), scenario === "move");
      if (scenario === "move") {
        assert.deepEqual(readPendingShutdownBackup(f.workspace), new Set([id]));
        await initializeDashboard(f.workspace, () => lifetime, async () => ({ primaryDisplay: null }));
        assert.equal(readPendingShutdownBackup(f.workspace), undefined);
        assert.equal(manifests().length, 2);
        assert.equal(manifests().includes(stage.slice(0, -".pending".length)), false);
        return;
      }
      assert.equal(readFileSync(broken + ".sqlite.tmp", "utf8"), "keep");
      assert.equal(warnings.mock.calls.filter(([message]) => String(message).includes("An unfinished backup file could not be identified.")).length, 1);
    } finally { await lifetime.close(); }
  };
  try {
    await restart();
    if (scenario !== "move") await restart();
  } finally { warnings.mockRestore(); }
}

export async function checkBackupFailure(f: Profile, id: string, scenario: "close" | "retention") {
  f.admission.release();
  f.machine.release();
  writePendingShutdownBackup(f.workspace, [id]);
  const warnings = vi.spyOn(process.stderr, "write");
  const retain = vi.spyOn(retention, "retainCleanShutdownBackups");
  const close = fs.close;
  const stream = fs.createReadStream;
  let target: number | undefined;
  const reads = vi.spyOn(fs, "createReadStream").mockImplementation((path, options) => {
    const reader = stream(path, options);
    if (String(path).endsWith(".sqlite.tmp")) reader.once("open", fd => { target = fd; });
    return reader;
  });
  const closes = vi.spyOn(fs, "close").mockImplementation((fd, callback) => {
    close(fd, error => {
      if (scenario !== "close" || fd !== target) return callback?.(error);
      target = undefined;
      callback?.(error ?? new Error("close failed"));
    });
  });
  if (scenario === "retention") retain.mockRejectedValueOnce(new Error("retention failed"));
  syncBuiltinESMExports();
  try {
    const stop = backupNotedPeopleAtCleanShutdown(f.workspace, f.lifetime, clock);
    if (scenario === "close") await assert.rejects(stop, hasUnprovedSourceClosure);
    else {
      await stop;
      assert.ok(readdirSync(join(f.stateRoot, "backups", "authority")).some(name => name.endsWith(".shutdown.sqlite.manifest.json")));
      assert.ok(warnings.mock.calls.some(([message]) => String(message).includes("Backup made. Clean-up is not finished.")));
    }
    assert.equal(warnings.mock.calls.some(([message]) => String(message).includes("Backup not made.")), false);
    assert.deepEqual(readPendingShutdownBackup(f.workspace), new Set([id]));
  } finally {
    closes.mockRestore();
    reads.mockRestore();
    retain.mockRestore();
    warnings.mockRestore();
    syncBuiltinESMExports();
  }
}
