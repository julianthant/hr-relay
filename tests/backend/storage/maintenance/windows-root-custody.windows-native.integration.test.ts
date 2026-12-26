import assert from "node:assert/strict";
import { once } from "node:events";
import { linkSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, vi } from "vitest";
import { z } from "zod";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { profileProcessQuery } from "../../../../src/backend/storage/maintenance/process-closure.js";
import { withWindowsRootCustody } from "../../../../src/backend/storage/maintenance/windows-root-custody.js";
import { startOwnedChild } from "../../../support/helpers/owned-child.js";
import { createWindowsPrivateFixture } from "../../../support/helpers/windows-private-path-fixture.js";

const holder = String.raw`
const assert = require("node:assert/strict")
const koffi = require("koffi")
const kernel = koffi.load("kernel32.dll")
const open = kernel.func("void * __stdcall CreateFileW(str16, uint32, uint32, void *, uint32, uint32, void *)")
const close = kernel.func("int __stdcall CloseHandle(void *)")
const mode = process.env.HOLD_MODE
let release = () => {}
if (mode !== "command") {
  const file = open(process.env.HOLD_PATH, mode === "writer" ? 0x40000000 : 0x80000000, 7, null, 3, 0x02000000, null)
  assert.ok(file && file !== -1n && file !== 0xffffffffffffffffn)
  release = () => assert.equal(close(file), 1)
  if (mode === "mapping") {
    const create = kernel.func("void * __stdcall CreateFileMappingW(void *, void *, uint32, uint32, uint32, str16)")
    const map = kernel.func("void * __stdcall MapViewOfFile(void *, uint32, uint32, uint32, size_t)")
    const unmap = kernel.func("int __stdcall UnmapViewOfFile(void *)")
    const section = create(file, null, 2, 0, 0, null)
    assert.ok(section)
    const view = map(section, 4, 0, 0, 0)
    assert.ok(view)
    assert.equal(close(section), 1)
    release()
    assert.equal(koffi.decode(view, "uint8"), 83)
    release = () => {
      assert.equal(koffi.decode(view, "uint8"), 83)
      assert.equal(unmap(view), 1)
    }
  }
}
process.on("message", message => {
  if (message === "release" || message === "stop") {
    release()
    release = () => {}
    if (message === "stop") process.disconnect()
  }
})
process.send("ready")
`;

async function hold(path: string, mode: string) {
  return startOwnedChild({
    command: process.execPath,
    args: ["-e", holder, ...(mode === "command" ? [path] : [])],
    env: { ...process.env, HOLD_PATH: path, HOLD_MODE: mode },
    readyMs: 5000,
    stopMs: 3000,
    stdio: "ipc",
    async ready(child, signal) {
      z.tuple([z.literal("ready"), z.undefined()]).parse(await once(child, "message", { signal }));
    },
  });
}

async function setup(resources: AsyncDisposableStack) {
  const fixture = createWindowsPrivateFixture();
  resources.defer(fixture.close);
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  resources.defer(() => lifetime.close());
  const admission = acquireEntrypointAdmission(fixture.root, "exclusive", lifetime);
  resources.defer(() => admission.release());
  const root = join(fixture.root, "stopped");
  const nested = join(root, "nested");
  mkdirSync(nested, { recursive: true });
  const file = join(nested, "sample.db");
  const database = new DatabaseSync(file);
  try {
    database.exec("CREATE TABLE sample(value INTEGER)");
  } finally {
    database.close();
  }
  const run = (step: Parameters<typeof withWindowsRootCustody>[2]) => withWindowsRootCustody(admission, root, step);
  return { root, nested, file, lifetime, run };
}

describe.skipIf(process.platform !== "win32")("Windows stopped root custody", () => {
  it.each(["reader", "writer", "directory", "mapping", "command"])("refuses a persistent %s and releases custody", async mode => {
    await using resources = new AsyncDisposableStack();
    const { nested, file, run, lifetime } = await setup(resources);
    const visitor = await hold(mode === "directory" ? nested : file, mode);
    resources.defer(visitor.stop);
    const calls = vi.spyOn(profileProcessQuery, "spawnSync");
    resources.defer(() => calls.mockRestore());
    const step = vi.fn(() => undefined);
    assert.throws(() => run(step), { message: mode === "command" ? "windows-root-command" : "windows-root-busy" });
    assert.equal(step.mock.calls.length, 0);
    assert.equal(calls.mock.calls.length, mode === "command" ? 1 : 5);
    lifetime.assertRuntimeAvailable();
    await visitor.stop();
    run(step);
    assert.equal(step.mock.calls.length, 1);
  });

  it("rechecks a visitor who leaves after the first probe", async () => {
    await using resources = new AsyncDisposableStack();
    const { file, run } = await setup(resources);
    const visitor = await hold(file, "reader");
    resources.defer(visitor.stop);
    const query = profileProcessQuery.spawnSync;
    const calls = vi.spyOn(profileProcessQuery, "spawnSync");
    resources.defer(() => calls.mockRestore());
    calls.mockImplementationOnce((...args) => {
      visitor.child.send("release");
      return query(...args);
    });
    run(() => {
      assert.ok(calls.mock.calls.length >= 3 && calls.mock.calls.length <= 5);
    });
  });

  it("rejects a sidecar created between the first two inventories", async () => {
    await using resources = new AsyncDisposableStack();
    const { file, run } = await setup(resources);
    const query = profileProcessQuery.spawnSync;
    const calls = vi.spyOn(profileProcessQuery, "spawnSync");
    resources.defer(() => calls.mockRestore());
    calls.mockImplementationOnce((...args) => {
      writeFileSync(file + "-shm", "synthetic");
      return query(...args);
    });
    assert.throws(() => run(() => assert.fail()), /windows-root-changed/u);
  });

  it("refuses incomplete process output without disclosing the root", async () => {
    await using resources = new AsyncDisposableStack();
    const { file, run, lifetime } = await setup(resources);
    const calls = vi.spyOn(profileProcessQuery, "spawnSync");
    resources.defer(() => calls.mockRestore());
    calls.mockReturnValueOnce({ pid: 1, output: [], status: 0, signal: null, stdout: file, stderr: "" });
    assert.throws(() => run(() => assert.fail()), { message: "windows-root-unproved" });
    lifetime.assertRuntimeAvailable();
  });

  it.each(["sidecar", "replacement", "junction", "hardlink"])("refuses a %s across the step", async change => {
    await using resources = new AsyncDisposableStack();
    const { root, file, run, lifetime } = await setup(resources);
    let entered = false;
    assert.throws(() => run(() => {
      entered = true;
      if (change === "sidecar") writeFileSync(file + "-wal", "synthetic");
      if (change === "junction") symlinkSync(root, join(root, "alias"), "junction");
      if (change === "hardlink") linkSync(file, join(root, "other"));
      if (change === "replacement") {
        renameSync(file, root + ".old");
        writeFileSync(file, "replacement");
      }
    }), /windows-root-(changed|unproved)/u);
    assert.equal(entered, true);
    lifetime.assertRuntimeAvailable();
  });

  it("holds Relay locks across SQLite, repeats the census and releases after an exception", async () => {
    await using resources = new AsyncDisposableStack();
    const { file, run, lifetime } = await setup(resources);
    const calls = vi.spyOn(profileProcessQuery, "spawnSync");
    resources.defer(() => calls.mockRestore());
    run(check => {
      assert.throws(() => lifetime.assertRuntimeAvailable(), { reason: "offline-maintenance-busy" });
      const db = new DatabaseSync(file);
      try {
        db.exec("INSERT INTO sample VALUES(7)");
      } finally {
        db.close();
      }
      const before = calls.mock.calls.length;
      check();
      assert.ok(calls.mock.calls.length >= before + 2);
      assert.throws(() => run(() => assert.fail()), /windows-root-unproved/u);
    });
    lifetime.assertRuntimeAvailable();
    const beforeFailure = calls.mock.calls.length;
    assert.throws(() => run(() => {
      throw new Error("step failed");
    }), /step failed/u);
    assert.ok(calls.mock.calls.length >= beforeFailure + 4);
    lifetime.assertRuntimeAvailable();
    const db = new DatabaseSync(file);
    try {
      assert.equal(db.prepare("SELECT value FROM sample").get()?.value, 7);
    } finally {
      db.close();
    }
  });
});
