import assert from "node:assert/strict";
import { once } from "node:events";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, vi } from "vitest";
import { createBrowserRoots } from "../../../../src/backend/storage/browser-roots.js";
import { profileProcessQuery } from "../../../../src/backend/storage/maintenance/process-closure.js";
import { proveWindowsProfileClosed } from "../../../../src/backend/storage/maintenance/profile-inventory.js";
import { createPrivateDirectory } from "../../../../src/backend/storage/private-path.js";
import { createBoundProfileFixture, withOfflineMaintenance } from "../../../support/helpers/admission-fixture.js";
import { startOwnedChild } from "../../../support/helpers/owned-child.js";

async function visitor(file: string, command: boolean) {
  return startOwnedChild({
    command: process.execPath,
    args: ["-e", `
      const fs = require("node:fs")
      const fd = process.env.HOLD ? fs.openSync(process.env.HOLD, "r") : undefined
      const limit = setTimeout(() => process.exit(2), 60000)
      process.on("disconnect", () => process.exit(0))
      process.on("message", () => {
        clearTimeout(limit)
        if (fd !== undefined) fs.closeSync(fd)
        process.disconnect()
      })
      process.send("ready")
    `, ...(command ? ["--", file.toUpperCase().replaceAll("\\", "/")] : [])],
    env: { ...process.env, HOLD: command ? "" : file },
    stdio: "ipc", readyMs: 5000, stopMs: 3000,
    async ready(child, signal) {
      const [message]: unknown[] = await once(child, "message", { signal });
      assert.equal(message, "ready");
    },
  });
}

async function setup(resources: AsyncDisposableStack, closed = true) {
  const fixture = await createBoundProfileFixture({ windowsSeed: true });
  resources.defer(() => fixture.close());
  const profileId = fixture.machine.readProfileRegistry().activeProfileId;
  assert.ok(profileId);
  const admission = fixture.machine.profiles.admitProfile(profileId);
  resources.defer(() => admission.release());
  const profileRoot = join(admission.stateRoot, "browsers");
  const profileDirectory = join(profileRoot, "workflow-host");
  const roots = createBrowserRoots(admission);
  const launch = roots.beginLaunch({ profileId: admission.profileBinding.profileId, profileRoot, profileDirectory,
    credentialFingerprint: null, owner: { kind: "workflow-host" } });
  createPrivateDirectory(profileDirectory, { recursive: true, mode: 0o700 });
  const file = join(profileDirectory, "sample");
  writeFileSync(file, "synthetic");
  launch.opened();
  if (closed) {
    launch.closing();
    launch.closed();
  }
  const run = (probe: (root: string, directory: string) => Promise<void>) => withOfflineMaintenance(admission,
    operation => proveWindowsProfileClosed(admission, operation, { signal: new AbortController().signal, probe }));
  return { run, file, profileRoot, profileDirectory, roots, launch, fixture };
}

describe.skipIf(process.platform !== "win32")("stopped Windows profile closure", () => {
  it("requires fresh native closure under the same maintenance lease for each proof", async () => {
    await using resources = new AsyncDisposableStack();
    const { run, file, profileRoot, profileDirectory, roots, fixture } = await setup(resources);
    const before = roots.inventory();
    const probe = vi.fn(async (root: string, directory: string) => {
      assert.equal(root, profileRoot);
      assert.equal(directory, profileDirectory);
      assert.throws(() => fixture.lifetime.assertRuntimeAvailable(), { reason: "offline-maintenance-busy" });
      const browser = await visitor(file, true);
      await browser.stop();
      assert.equal(browser.child.exitCode, 0);
    });
    await run(probe);
    await run(probe);
    assert.equal(probe.mock.calls.length, 2);
    assert.deepEqual(roots.inventory(), { ...before, revision: before.revision + 6, nextGeneration: before.nextGeneration + 2 });
    fixture.lifetime.assertRuntimeAvailable();
  });

  it.each(["command", "reader"])("refuses a live %s before probing a closed browser", async mode => {
    await using resources = new AsyncDisposableStack();
    const { run, file } = await setup(resources);
    const child = await visitor(file, mode === "command");
    resources.defer(child.stop);
    const probe = vi.fn(async () => undefined);
    await assert.rejects(run(probe), { message: mode === "command" ? "windows-root-command" : "windows-root-busy" });
    assert.equal(probe.mock.calls.length, 0);
  });

  it("refuses a browser without a recorded end", async () => {
    await using resources = new AsyncDisposableStack();
    const { run, launch } = await setup(resources, false);
    const probe = vi.fn(async () => undefined);
    try {
      await assert.rejects(run(probe), /windows-profile-browser-unproved/u);
      assert.equal(probe.mock.calls.length, 0);
    } finally {
      launch.closing();
      launch.closed();
    }
  });

  it.each(["replacement", "addition", "late command", "unreadable"])("invalidates closure after %s during the probe", async scenario => {
    await using resources = new AsyncDisposableStack();
    const { run, file, fixture } = await setup(resources);
    const probe = vi.fn(async () => {
      if (scenario === "replacement") {
        renameSync(file, join(fixture.workspace, "previous"));
        writeFileSync(file, "synthetic");
      }
      if (scenario === "addition") writeFileSync(file + ".new", "synthetic");
      if (scenario === "late command") resources.defer((await visitor(file, true)).stop);
      if (scenario === "unreadable") {
        const query = vi.spyOn(profileProcessQuery, "spawnSync");
        resources.defer(() => query.mockRestore());
        query.mockReturnValueOnce({ pid: 1, output: [], status: 23, signal: null, stdout: "", stderr: "" });
      }
    });
    const message = scenario === "late command" ? "windows-root-command" : scenario === "unreadable" ? "windows-root-unproved" : "windows-root-changed";
    await assert.rejects(run(probe), { message });
    assert.equal(probe.mock.calls.length, 1);
  });
});
