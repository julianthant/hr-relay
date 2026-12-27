import assert from "node:assert/strict";
import { constants, copyFileSync, lstatSync, readFileSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import { backupRegisteredPeopleAtCleanShutdown } from "../../../../src/backend/app/composition/shutdown-backup.js";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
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
