import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import lock from "../../../package-lock.json" with { type: "json" };
import { stageWindowsBrowser, verifyWindowsBrowser } from "../../../scripts/build/windows-browser.js";
import { windowsRuntimeDigest } from "../../../scripts/build/windows-integrity.js";
import { stageFastDuoExtension } from "../../../src/backend/runtime/browser/fast-duo-extension.js";
import { captureNode } from "../../support/helpers/owned-child.js";
import { ownJobs, workerReply } from "../../support/helpers/windows-job-request.js";
import { createWindowsPrivateFixture } from "../../support/helpers/windows-private-path-fixture.js";

async function stagePlaywright(script: string, runtime: string, cache?: string) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^npm_config_offline$/iu.test(key) || (cache && /^npm_config_cache$/iu.test(key))) delete env[key];
  }
  env.npm_config_offline = "true";
  if (cache) {
    env.npm_config_cache = cache;
    const cli = join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
    const cwd = resolve(dirname(script), "../..");
    const { stdout } = await captureNode([cli, "config", "get", "cache", "offline"], { cwd, env, timeoutMs: 120_000 });
    assert.ok(stdout.trim().replaceAll("\r", "") === `cache=${cache}\noffline=true`, "Offline staging requires the empty cache");
  }
  return captureNode(["--import", "tsx", script, runtime, "playwright"], {
    env,
    timeoutMs: 120_000,
  });
}

it.skipIf(process.platform !== "win32")("stages only verified Playwright archives despite local edits and refuses unavailable bytes", { timeout: 120_000 }, async () => {
  const fixture = createWindowsPrivateFixture();
  try {
    const project = join(fixture.root, "project");
    const installed = join(project, "node_modules", "playwright");
    const script = join(project, "scripts/build/windows-packages.ts");
    mkdirSync(dirname(script), { recursive: true });
    mkdirSync(installed, { recursive: true });
    mkdirSync(join(project, "node_modules/playwright-core"));
    for (const path of ["package.json", "package-lock.json", "scripts/build/windows-packages.ts", "scripts/build/windows-modules.ts",
      "node_modules/.package-lock.json", "node_modules/playwright/package.json", "node_modules/playwright-core/package.json"]) {
      copyFileSync(path, join(project, path));
    }
    for (const path of ["src", "scripts/ci", "node_modules/zod"]) {
      symlinkSync(resolve(path), join(project, path), "junction");
    }
    writeFileSync(join(installed, "cli.js"), "throw new Error('changed')");
    writeFileSync(join(installed, "extra.js"), "unexpected");
    const runtime = join(fixture.root, "runtime");
    mkdirSync(runtime);
    await stagePlaywright(script, runtime);
    const staged = join(runtime, "node_modules/playwright");
    assert.deepEqual(readFileSync(join(staged, "cli.js")), readFileSync("node_modules/playwright/cli.js"));
    assert.equal(existsSync(join(staged, "extra.js")), false);
    const refused = join(fixture.root, "refused");
    mkdirSync(refused);
    const emptyCache = join(fixture.root, "empty-cache");
    mkdirSync(emptyCache);
    await assert.rejects(stagePlaywright(script, refused, emptyCache), {
      code: 1, stderr: /windows-package-integrity: node_modules\/playwright[\s\S]*ENOENT/u,
    });
    assert.equal(existsSync(join(refused, "node_modules")), false);
    for (const integrity of [undefined, "sha512-" + Buffer.alloc(64).toString("base64"), lock.packages["node_modules/playwright-core"].integrity]) {
      const altered = structuredClone(lock);
      Object.assign(altered.packages["node_modules/playwright"], { integrity });
      writeFileSync(join(project, "package-lock.json"), JSON.stringify(altered));
      await assert.rejects(stagePlaywright(script, refused), /windows-package-integrity: node_modules\/playwright/u);
    }
    assert.equal(existsSync(join(refused, "node_modules/playwright")), false);
  } finally {
    fixture.close();
  }
});

it.skipIf(process.platform !== "win32")("loads staged Duo in bundled full Chromium and ends it on worker loss", { timeout: 120_000 }, async () => {
  const fixture = createWindowsPrivateFixture();
  const jobs = ownJobs();
  try {
    const root = fixture.root;
    const runtime = join(root, "relay");
    mkdirSync(join(root, "node"));
    mkdirSync(join(runtime, "dist"), { recursive: true });
    const browsers = join(runtime, "node_modules", "playwright-core", ".local-browsers");
    await stagePlaywright("scripts/build/windows-packages.ts", runtime);
    assert.throws(() => verifyWindowsBrowser(browsers), /windows-browser-incomplete/u);
    const executable = stageWindowsBrowser(runtime);
    const inventory = windowsRuntimeDigest(root);
    cpSync("fast-duo", join(root, "source"), { recursive: true });
    stageFastDuoExtension(join(root, "source"), join(root, "extension"), "workflow");
    vi.stubEnv("PLAYWRIGHT_BROWSERS_PATH", "0");
    const worker = jobs.start(root, "bundled");
    assert.equal(await workerReply(worker.child), "ready");
    assert.equal(readFileSync(join(root, "browser-path"), "utf8"), executable);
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
