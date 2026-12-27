import assert from "node:assert/strict";
import { constants, copyFileSync, lstatSync, readFileSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import { backupRegisteredPeopleAtCleanShutdown } from "../../../../src/backend/app/composition/shutdown-backup.js";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import * as custody from "../../../../src/backend/storage/maintenance/windows-backup-custody.js";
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

async function restart(f: WindowsProfileCopy, clock: Clock, warn: boolean) {
  using warnings = vi.spyOn(process.stderr, "write");
  await initializeRegisteredPersonStores(f.workspace, f.lifetime, { primaryDisplay: null }, clock);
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
      throw new Error("abort-before-log-creation");
    } };
  });
  try {
    await assert.rejects(backupRegisteredPeopleAtCleanShutdown(f.workspace, f.lifetime, clock), { name: "AutomaticShutdownBackupError" });
  } finally { spy.mockRestore(); }
  assert.ok(prefix);
  checkFiles(directory, expected);
  await restart(f, clock, displaced);
  if (displaced) recordMarker(expected, prefix);
  checkFiles(directory, expected);
}

export async function checkNativeMove(f: WindowsProfileCopy, clock: Clock, suffix: string, replace: boolean) {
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
  const check = (extra: string[]) => {
    assert.deepEqual(readdirSync(directory).map(name => join(directory, name)).sort(), [...expected.keys(), ...extra].sort());
    for (const [path, proof] of expected) assert.deepEqual(snapshot(path), proof);
  };
  check([]);
  const warnings = vi.spyOn(process.stderr, "write");
  try {
    await initializeRegisteredPersonStores(f.workspace, f.lifetime, { primaryDisplay: null }, clock);
    assert.equal(warnings.mock.calls.filter(([message]) => String(message).includes("An unfinished backup file could not be identified.")).length, 1);
    const marker = note.replace(/\.attempt$/u, ".reported");
    check([marker]);
    assert.equal(readFileSync(marker).length, 0);
  } finally { warnings.mockRestore(); }
}
