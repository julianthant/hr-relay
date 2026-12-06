import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it, vi } from "vitest";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { AuthoritySourceClosureUnprovedError } from "../../../../src/backend/storage/source-closure.js";

const sha256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
const modes = ["verifiedReadOnlyCopy", "verifiedReadOnlyCopyAsync"] as const;
const roots: string[] = [];
const owners: RuntimeAdmission[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const owner of owners.splice(0)) owner.release();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true });
});

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "admission-copy-")));
  roots.push(root);
  const owner = RuntimeAdmission.issue.syntheticFixture(join(root, "state.db"));
  owners.push(owner);
  const path = join(root, "copy.db");
  fs.writeFileSync(path, "abc", { mode: 0o600 });
  return { root, owner, path };
}

function observeCopyClose(path: string, close: (fd: number) => void) {
  const openSync = fs.openSync, closeSync = fs.closeSync;
  let descriptor: number | undefined;
  vi.spyOn(fs, "openSync").mockImplementation((file, flags, mode) => {
    const fd = openSync(file, flags, mode);
    if (file === path) descriptor = fd;
    return fd;
  });
  vi.spyOn(fs, "closeSync").mockImplementation(fd => {
    if (fd !== descriptor) return closeSync(fd);
    descriptor = undefined;
    close(fd);
  });
  syncBuiltinESMExports();
}

it.each(modes)("%s binds a read-only admission to the matching copy digest", async method => {
  const { path, owner } = fixture();
  await assert.rejects(async () => owner.copies[method](path, "0".repeat(64)), /inspected copy digest changed/u);
  const copy = await owner.copies[method](path, sha256);
  try {
    copy.checks.assertReadOnlyAuthorityDatabase(path);
    assert.throws(() => copy.assertWritable());
  } finally { copy.release(); }
});

it.each(modes)("%s refuses hard links and paths through directory links", async method => {
  const { root, path, owner } = fixture();
  const hardlink = join(root, "hardlink.db");
  fs.linkSync(path, hardlink);
  await assert.rejects(async () => owner.copies[method](path, sha256), /inspected copy has unsafe shape/u);
  fs.unlinkSync(hardlink);

  const target = join(root, "target"), alias = join(root, "alias");
  fs.mkdirSync(target, { mode: 0o700 });
  fs.renameSync(path, join(target, "copy.db"));
  fs.symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(async () => owner.copies[method](join(alias, "copy.db"), sha256), /inspected copy path contains symlink/u);
});

it("refuses a different inode with identical bytes after the async digest closes", async () => {
  const { root, path, owner } = fixture();
  const replacement = join(root, "replacement.db"), original = fs.statSync(path);
  fs.writeFileSync(replacement, "abc", { mode: 0o600 });
  assert.notEqual(fs.statSync(replacement).ino, original.ino);
  const closeSync = fs.closeSync;
  observeCopyClose(path, fd => {
    closeSync(fd);
    if (fs.existsSync(replacement)) fs.renameSync(replacement, path);
  });

  await assert.rejects(owner.copies.verifiedReadOnlyCopyAsync(path, sha256), /inspected copy digest changed/u);
  assert.notEqual(fs.statSync(path).ino, original.ino);
  assert.equal(fs.readFileSync(path, "utf8"), "abc");
});

it.each(modes)("%s refuses issuance when the checked descriptor cannot be closed", async method => {
  const { path, owner } = fixture();
  const fault = new Error("synthetic copy descriptor close failure");
  const closeSync = fs.closeSync;
  let unclosed: number | undefined;
  observeCopyClose(path, fd => {
    unclosed = fd;
    throw fault;
  });

  try {
    await assert.rejects(async () => owner.copies[method](path, sha256), error => {
      assert.ok(error instanceof AuthoritySourceClosureUnprovedError);
      assert.deepEqual(error.errors, [fault]);
      return true;
    });
    assert.notEqual(unclosed, undefined);
  } finally {
    if (unclosed !== undefined) closeSync(unclosed);
  }
});
