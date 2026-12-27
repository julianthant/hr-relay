import assert from "node:assert/strict";
import { constants, copyFileSync, existsSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { vi } from "vitest";
import { backupRegisteredPeopleAtCleanShutdown } from "../../../../src/backend/app/composition/shutdown-backup.js";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import * as privateFiles from "../../../../src/backend/storage/configuration/credential-safe-file.js";
import * as custody from "../../../../src/backend/storage/maintenance/windows-backup-custody.js";
import { writePrivateStage } from "../../../../src/backend/storage/private-path.js";
import { shutdownManifestToken } from "../../../../src/backend/storage/sqlite/backup-manifests.js";
import { parseBackupManifestFile } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { backupFailure } from "./custody-availability.windows-diagnostics.js";
import * as windowsPaths from "../../../../src/backend/storage/windows-private-path.js";
import * as handles from "../../../../src/backend/storage/windows-backup-handles.js";
import type { Clock } from "../../../../src/rules/time/clock.js";
import type { WindowsProfileCopy } from "../../../support/helpers/windows-profile-template.js";

export function displace(path: string, replace: boolean) {
  renameSync(path, path + ".held");
  if (replace) copyFileSync(path + ".held", path, constants.COPYFILE_EXCL);
}

function snapshot(path: string) {
  const { dev, ino, nlink } = lstatSync(path, { bigint: true });
  assert.equal(nlink, 1n);
  return { dev, ino, bytes: readFileSync(path) };
}

type Evidence = Map<string, ReturnType<typeof snapshot>>;

function checkFiles(directory: string, expected: Evidence) {
  assert.deepEqual(readdirSync(directory).map(name => join(directory, name)).sort(), [...expected.keys()].sort());
  for (const [path, proof] of expected) assert.deepEqual(snapshot(path), proof);
}

async function restart(f: WindowsProfileCopy, clock: Clock, warn: boolean, replay?: { path: string; proof?: ReturnType<typeof snapshot> }) {
  await f.closeController();
  using reads = vi.spyOn(privateFiles, "readPrivateFile");
  using warnings = vi.spyOn(process.stderr, "write");
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  try { await initializeRegisteredPersonStores(f.workspace, lifetime, { primaryDisplay: null }, clock); }
  finally { await lifetime.close(); }
  assert.ok(!warnings.mock.calls.some(([message]) => String(message).includes("Backup clean-up is not finished")));
  if (replay) {
    const index = reads.mock.calls.findIndex(([path, options]) => path === replay.path && options.maxBytes === (replay.proof ? 64_000 : 4096));
    assert.ok(index >= 0);
    const result = reads.mock.results[index];
    assert.ok(result.type === "return");
    const file = result.value;
    if (replay.proof) {
      assert.ok(file);
      assert.deepEqual(file.bytes, replay.proof.bytes);
      assert.equal(BigInt(file.identity.device), replay.proof.dev);
      assert.equal(BigInt(file.identity.inode), replay.proof.ino);
    } else assert.equal(file, undefined);
  }
  const diagnostic = "[dashboard] An unfinished backup file could not be identified. Relay left it in place.\n";
  const messages = warnings.mock.calls.map(([message]) => String(message)).filter(message => message.includes("An unfinished backup file"));
  assert.deepEqual(messages, warn ? [diagnostic] : []);
}

function recordMarker(expected: Evidence, prefix: string) {
  const marker = prefix + ".reported";
  const proof = snapshot(marker);
  assert.equal(proof.bytes.length, 0);
  expected.set(marker, proof);
}

export async function checkEarlyAbort(f: WindowsProfileCopy, clock: Clock, displaced: boolean) {
  f.admission.release();
  f.machine.release();
  const directory = join(f.stateRoot, "backups", "authority");
  const sibling = join(directory, "unrelated");
  const expected: Evidence = new Map();
  const factory = custody.backupPublication;
  const interruption = new Error("abort-before-log-creation");
  let prefix = "";
  const spy = vi.spyOn(custody, "backupPublication").mockImplementation(() => {
    const files = factory();
    return { ...files, prepareLogs(root, state) {
      files.prepareLogs(root, state);
      assert.equal(state, join(root, "state.sqlite.tmp"));
      assert.deepEqual(readdirSync(root), ["state.sqlite.tmp"]);
      const note = root.slice(0, -".logs.tmp".length) + ".attempt";
      const receipt = snapshot(note);
      const original = snapshot(state);
      assert.ok(receipt.bytes.length);
      if (displaced) {
        expected.set(note, receipt);
        expected.set(sibling, original);
        renameSync(state, sibling);
      }
      prefix = note.slice(0, -".attempt".length);
      throw interruption;
    } };
  });
  try {
    await assert.rejects(backupRegisteredPeopleAtCleanShutdown(f.workspace, f.lifetime, clock), error => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, "AutomaticShutdownBackupError");
      assert.equal(error.cause, interruption);
      return true;
    });
  } finally { spy.mockRestore(); }
  assert.ok(prefix);
  checkFiles(directory, expected);
  await restart(f, clock, displaced);
  if (displaced) recordMarker(expected, prefix);
  checkFiles(directory, expected);
}

async function checkNativeMove(f: WindowsProfileCopy, clock: Clock, suffix: string, replace: boolean) {
  const directory = join(f.stateRoot, "backups", "authority");
  const native = handles.loadCustodyNative();
  let member = "", note = "";
  const expected = new Map<string, ReturnType<typeof snapshot>>();
  const spy = vi.spyOn(handles, "loadCustodyNative").mockReturnValue({ ...native, publishBackupMember(stage, path) {
    native.publishBackupMember(stage, path);
    if (!path.endsWith(suffix || ".sqlite")) return;
    const receipt = readdirSync(directory).find(name => name.endsWith(".attempt"));
    assert.ok(receipt);
    note = join(directory, receipt);
    member = path;
    expected.set(note, snapshot(note));
    expected.set(path + ".held", snapshot(path));
    displace(path, replace);
    if (replace) expected.set(path, snapshot(path));
  } });
  try {
    await assert.rejects(backupRegisteredPeopleAtCleanShutdown(f.workspace, f.lifetime, clock), { name: "AutomaticShutdownBackupError" });
  } finally { spy.mockRestore(); }
  assert.ok(member && note && readFileSync(note).length);
  assert.equal(expected.size, replace ? 3 : 2);
  if (replace) assert.deepEqual(readFileSync(member), readFileSync(member + ".held"));
  checkFiles(directory, expected);
  await restart(f, clock, true);
  recordMarker(expected, note.slice(0, -".attempt".length));
  checkFiles(directory, expected);
}

export async function checkPublishedMember(f: WindowsProfileCopy, clock: Clock, scenario: string) {
  f.admission.release();
  f.machine.release();
  const directory = join(f.stateRoot, "backups", "authority");
  const before = scenario.startsWith("before");
  const replace = scenario.includes("replace");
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
  const restore = scenario === "after restore state";
  if (!restore) rmSync(member + (journal ? "-journal" : ".held"));
  await replayPublication(f, clock, manifest, { member, journal, replace, restore });
}

type Replay = { member: string; journal: boolean; replace: boolean; restore: boolean };

async function replayPublication(f: WindowsProfileCopy, clock: Clock, manifest: string, change: Replay) {
  const directory = dirname(manifest);
  const state = manifest.slice(0, -".manifest.json".length);
  const token = shutdownManifestToken(manifest);
  assert.ok(token);
  const prefix = join(directory, ".authority-" + token);
  const note = prefix + ".attempt";
  const stage = prefix + ".manifest.json.tmp";
  const held = change.member + ".held";
  const publication = snapshot(manifest);
  const expected: Evidence = new Map([[manifest, publication], [note, snapshot(note)]]);
  for (const path of [state, state + ".timeline.db", state + ".dashboard.db"]) {
    if (path !== change.member || change.replace || change.journal) expected.set(path, snapshot(path));
  }
  if (change.restore) expected.set(held, snapshot(held));
  assert.equal(lstatSync(stage, { throwIfNoEntry: false }), undefined);
  checkFiles(directory, expected);
  await restart(f, clock, !change.journal, { path: manifest, proof: publication });
  expected.delete(manifest);
  expected.set(stage, publication);
  if (change.journal) expected.delete(note);
  else recordMarker(expected, prefix);
  checkFiles(directory, expected);
  if (change.restore) {
    const original = expected.get(held);
    assert.ok(original);
    renameSync(held, change.member);
    expected.delete(held);
    expected.set(change.member, original);
    checkFiles(directory, expected);
  }
  if (change.journal) {
    await restart(f, clock, true, { path: note });
    recordMarker(expected, prefix);
  } else {
    await restart(f, clock, false, { path: stage, proof: publication });
    if (change.restore) expected.delete(note);
  }
  checkFiles(directory, expected);
}

function rollbackFailure(error: unknown, displaced: boolean) {
  assert.ok(error instanceof Error && error.name === "AutomaticShutdownBackupError");
  const cause = error.cause;
  assert.ok(cause instanceof Error);
  if (!displaced) assert.equal(backupFailure(error).cause?.message, "authority-readonly-source-changed");
  else {
    assert.equal(cause.message, "windows-backup-pending");
    const rollback = cause.cause;
    assert.ok(rollback instanceof AggregateError);
    assert.equal(rollback.message, "windows-backup-rollback-failed");
    const source: unknown = rollback.errors[0];
    const cleanup: unknown = rollback.errors[1];
    assert.ok(source instanceof Error && source.message === "authority-readonly-source-changed");
    assert.ok(cleanup instanceof Error && "reason" in cleanup && cleanup.reason === "native-backup-identity-changed");
    assert.equal(rollback.cause, cleanup);
  }
  return true;
}

export async function checkManifestRollback(f: WindowsProfileCopy, clock: Clock, scenario: string, databaseFiles: (root: string) => unknown) {
  const displaced = scenario.endsWith("substitution");
  const directory = join(f.stateRoot, "backups", "authority");
  const paths = readdirSync(directory).map(name => join(directory, name));
  const expected: Evidence = new Map(paths.map(path => [path, snapshot(path)]));
  const publish = windowsPaths.publishWindowsPrivateFile;
  const native = handles.loadCustodyNative();
  let manifest = "", prefix = "", identity = "", removed = false;
  let after: unknown;
  const move = vi.spyOn(windowsPaths, "publishWindowsPrivateFile").mockImplementation((stage, target) => {
    if (!target.endsWith(".manifest.json")) return publish(stage, target);
    const wal = join(f.stateRoot, "dashboard.db-wal");
    if (scenario === "WAL at manifest move") writePrivateStage(wal, Buffer.alloc(0));
    publish(stage, target);
    const original = snapshot(target);
    assert.equal(existsSync(stage), false);
    manifest = target;
    identity = [original.dev, original.ino].join("/");
    prefix = stage.slice(0, -".manifest.json.tmp".length);
    if (displaced) {
      displace(target, true);
      expected.set(target + ".held", original);
      expected.set(target, snapshot(target));
      expected.set(prefix + ".attempt", snapshot(prefix + ".attempt"));
    }
    if (scenario !== "WAL at manifest move") writePrivateStage(wal, Buffer.alloc(0));
    after = databaseFiles(f.stateRoot);
  });
  const cleanup = vi.spyOn(handles, "loadCustodyNative").mockReturnValue({ ...native, removeBackup(path, id, folder) {
    if (path === manifest) assert.equal(id, identity);
    native.removeBackup(path, id, folder);
    if (path === manifest) removed = true;
  } });
  try {
    await assert.rejects(backupRegisteredPeopleAtCleanShutdown(f.workspace, f.lifetime, clock), error => rollbackFailure(error, displaced));
  } finally {
    cleanup.mockRestore();
    move.mockRestore();
  }
  assert.ok(manifest && after);
  assert.equal(removed, !displaced);
  assert.deepEqual(databaseFiles(f.stateRoot), after);
  checkFiles(directory, expected);
  rmSync(join(f.stateRoot, "dashboard.db-wal"));
  await restart(f, clock, displaced);
  if (displaced) recordMarker(expected, prefix);
  checkFiles(directory, expected);
}
