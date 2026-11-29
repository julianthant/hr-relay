import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron, type ElectronApplication, type Page } from "playwright";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { scaledMs } from "../support/time-scale.js";

const repository = fileURLToPath(new URL("../..", import.meta.url));
const fixture = fileURLToPath(new URL("../support/helpers/electron-backend-fixture.mjs", import.meta.url));
const ORIGIN = /^http:\/\/127\.0\.0\.1:3941\//u;

let root: string;
let opened: ElectronApplication[];

function environment(): Record<string, string> {
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  return { ...env, RELAY_RUNTIME_PROFILE: "staging", RELAY_TEST_ELECTRON_WORKSPACE: join(root, "Relay-staging"),
    NODE_OPTIONS: `--import ${fixture}`, npm_node_execpath: process.execPath };
}

async function launch(): Promise<ElectronApplication> {
  const app = await _electron.launch({ args: [join(repository, "electron", "main.ts"), `--user-data-dir=${join(root, "electron")}`],
    cwd: repository, env: environment(), timeout: scaledMs(120_000) });
  opened.push(app);
  return app;
}

function descendants(pid: number): number[] {
  const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).trim().split("\n")
    .map(row => row.trim().split(/\s+/u).map(Number));
  const found: number[] = [];
  const visit = (parent: number) => { for (const [child, of] of rows) if (of === parent) { found.push(child); visit(child); } };
  visit(pid);
  return found;
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function backendPid(app: ElectronApplication): Promise<number> {
  const main = app.process().pid;
  assert.ok(main !== undefined);
  return await vi.waitFor(() => {
    const pid = descendants(main).find(child => execFileSync("ps", ["-o", "command=", "-p", String(child)], { encoding: "utf8" }).includes("relay-backend.ts"));
    assert.ok(pid !== undefined, "backend sidecar not started");
    return pid;
  }, { timeout: scaledMs(30_000) });
}

async function dashboard(app: ElectronApplication): Promise<Page> {
  const page = await app.firstWindow();
  await page.waitForURL(ORIGIN, { timeout: scaledMs(120_000) });
  await page.locator("#root h1").waitFor({ timeout: scaledMs(60_000) });
  return page;
}

async function quitWithoutOrphans(app: ElectronApplication): Promise<void> {
  const main = app.process().pid;
  assert.ok(main !== undefined);
  const tree = [main, ...descendants(main)];
  const exited = new Promise<number | null>(resolve => { app.process().once("exit", code => { resolve(code); }); });
  await app.evaluate(({ app: electron }) => { electron.quit(); });
  assert.equal(await exited, 0);
  await vi.waitFor(() => { assert.deepEqual(tree.filter(alive), []); }, { timeout: scaledMs(30_000) });
}

// Drives the real Electron shell on the staging profile ports over a disposable signed-out workspace.
describe.skipIf(process.platform !== "darwin")("Electron shell", { timeout: scaledMs(300_000) }, () => {
  beforeEach(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), "relay-electron-"));
    mkdirSync(join(root, "Relay-staging"), { mode: 0o700 });
    opened = [];
  });
  afterEach(async () => {
    for (const app of opened) if (app.process().exitCode === null) app.process().kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  });

  it("opens one sandboxed dashboard window on the backend and quits with no process left", async () => {
    const app = await launch();
    const page = await dashboard(app);
    assert.equal(await page.evaluate(() => typeof (globalThis as { require?: unknown }).require), "undefined");
    assert.equal(await page.evaluate(() => typeof (globalThis as { process?: unknown }).process), "undefined");
    assert.equal(await page.evaluate(() => window.open("https://example.com/") === null), true);
    await page.evaluate(() => { location.href = "https://example.com/"; });
    await new Promise(resolve => { setTimeout(resolve, 1000); });
    assert.match(page.url(), ORIGIN);
    assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1);
    await quitWithoutOrphans(app);
  });

  it("focuses the first window when Relay is launched again", async () => {
    const app = await launch();
    await dashboard(app);
    await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].minimize(); });
    const executable = await app.evaluate(() => process.execPath);
    const second = spawn(executable, [join(repository, "electron", "main.ts"), `--user-data-dir=${join(root, "electron")}`],
      { cwd: repository, env: environment(), stdio: "ignore" });
    assert.equal(await new Promise(resolve => { second.once("exit", resolve); }), 0);
    await vi.waitFor(async () => {
      assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(window => window.isMinimized()).join()), "false");
    }, { timeout: scaledMs(10_000) });
    await quitWithoutOrphans(app);
  });

  it("shows the boot log path when the backend crashes and leaves no orphan", async () => {
    const app = await launch();
    const page = await dashboard(app);
    const main = app.process().pid;
    assert.ok(main !== undefined);
    const backend = await backendPid(app);
    const tree = descendants(backend);
    process.kill(backend, "SIGKILL");
    await page.getByText("The backend stopped unexpectedly.").waitFor({ timeout: scaledMs(30_000) });
    await page.getByText(`Boot log: ${join(root, "electron", "backend.log")}`).waitFor();
    await vi.waitFor(() => { assert.deepEqual([backend, ...tree].filter(alive), []); }, { timeout: scaledMs(30_000) });
    await quitWithoutOrphans(app);
  });

  it("shows the backend's start failure when its port is taken", async () => {
    const server = createServer();
    await new Promise<void>(resolve => { server.listen(3941, "127.0.0.1", resolve); });
    try {
      const app = await launch();
      const page = await app.firstWindow();
      await page.getByText("A required local port is already in use.").waitFor({ timeout: scaledMs(120_000) });
      await page.getByText(`Boot log: ${join(root, "electron", "backend.log")}`).waitFor();
      await quitWithoutOrphans(app);
    } finally { await new Promise(resolve => { server.close(resolve); }); }
  });
});
