import assert from "node:assert/strict";
import { once } from "node:events";
import { cpSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { stageWindowsBrowser, verifyWindowsBrowser } from "../../../scripts/build/windows-browser.js";
import { windowsRuntimeDigest } from "../../../scripts/build/windows-integrity.js";
import { stageFastDuoExtension } from "../../../src/backend/runtime/browser/fast-duo-extension.js";
import { ownJobs, workerReply } from "../../support/helpers/windows-job-request.js";
import { createWindowsPrivateFixture } from "../../support/helpers/windows-private-path-fixture.js";

it.skipIf(process.platform !== "win32")("loads staged Duo in bundled full Chromium and ends it on worker loss", { timeout: 120_000 }, async () => {
  const fixture = createWindowsPrivateFixture();
  const jobs = ownJobs();
  try {
    const root = fixture.root;
    const runtime = join(root, "relay");
    mkdirSync(join(root, "node"));
    mkdirSync(join(runtime, "dist"), { recursive: true });
    const browsers = join(runtime, "node_modules", "playwright-core", ".local-browsers");
    mkdirSync(dirname(browsers), { recursive: true });
    assert.throws(() => verifyWindowsBrowser(browsers), /windows-browser-incomplete/u);
    const executable = stageWindowsBrowser(runtime);
    const inventory = windowsRuntimeDigest(root);
    cpSync("fast-duo", join(root, "source"), { recursive: true });
    stageFastDuoExtension(join(root, "source"), join(root, "extension"), "workflow");
    vi.stubEnv("PLAYWRIGHT_BROWSERS_PATH", browsers);
    const worker = jobs.start(root, "bundled");
    assert.equal(await workerReply(worker.child), "ready");
    const pid = Number(readFileSync(join(root, "browser-pid"), "utf8"));
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    process.kill(pid, 0);
    const exit = once(worker.child, "exit", { signal: AbortSignal.timeout(5_000) });
    assert.ok(worker.child.kill("SIGKILL"));
    await exit;
    await expect.poll(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        assert.ok(error instanceof Error && "code" in error && error.code === "ESRCH");
        return true;
      }
    }, { timeout: 7_000 }).toBe(true);
    const asset = join(dirname(executable), "resources.pak");
    unlinkSync(asset);
    assert.notEqual(windowsRuntimeDigest(root), inventory);
    assert.throws(() => verifyWindowsBrowser(browsers), /windows-browser-incomplete/u);
  } finally {
    vi.unstubAllEnvs();
    await jobs.stop();
    fixture.close();
  }
});
