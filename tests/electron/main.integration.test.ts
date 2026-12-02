import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { _electron, chromium, type ElectronApplication, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, it, vi } from "vitest";
import { z } from "zod";
import { scaledMs } from "../support/time-scale.js";
import { electronCheckout, electronFixtureOptions } from "../support/helpers/electron-checkout.js";

const ORIGIN = /^http:\/\/127\.0\.0\.1:3941\//u;
const QUESTION = "relay-test-quit-question:";
const require = createRequire(import.meta.url);
const electronBinary = z.string().parse(require("electron"));
const playwrightLoader = join(dirname(require.resolve("playwright-core/package.json")), "lib", "server", "electron", "loader.js");

let root: string;
// The shell copy and private backend bundle every launch runs: the real shell would start the shared dist/backend on the real workspace.
let checkout: Awaited<ReturnType<typeof electronCheckout>>;
// The launched processes, kept apart from the apps because Playwright drops an app's process once it closes.
let opened: ChildProcess[];
const questions = new WeakMap<ElectronApplication, string[]>();

interface Launch { path?: string; browser?: boolean; failStop?: boolean }

function environment({ path, ...fixture }: Launch = {}): Record<string, string> {
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  return { ...env, RELAY_RUNTIME_PROFILE: "staging", NODE_OPTIONS: fixtureOptions(fixture), ...(path === undefined ? {} : { PATH: path }) };
}

function fixtureOptions({ browser = false, failStop = false }: Launch = {}): string {
  return electronFixtureOptions(join(root, "Relay-staging"), checkout.generation,
    { ...browser ? { browser: chromium.executablePath() } : {}, ...failStop ? { failStop: "" } : {} });
}

/** Playwright drops NODE_OPTIONS before it starts Electron, so a wrapper restores the sidecar's binding preload. */
function electronWithFixture(options: Launch): string {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const wrapper = join(root, "electron-with-fixture.sh");
  writeFileSync(wrapper, `#!/bin/sh\nNODE_OPTIONS=${quote(fixtureOptions(options))} exec ${quote(electronBinary)} -r ${quote(playwrightLoader)} "$@"\n`, { mode: 0o700 });
  return wrapper;
}

async function launch(options: Launch = {}): Promise<ElectronApplication> {
  const app = await _electron.launch({ executablePath: electronWithFixture(options),
    args: [checkout.main, `--user-data-dir=${join(root, "electron")}`],
    cwd: checkout.root, env: environment(options), timeout: scaledMs(120_000) });
  opened.push(app.process());
  const asked: string[] = [];
  questions.set(app, asked);
  createInterface({ input: app.process().stdout! }).on("line", line => {
    if (line.startsWith(QUESTION)) asked.push(line.slice(QUESTION.length));
  });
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
    const pid = descendants(main).find(child => command(child).includes(join(checkout.generation, "relay-backend.js")));
    assert.ok(pid !== undefined, "backend sidecar not started");
    return pid;
  }, { timeout: scaledMs(30_000) });
}

async function dashboard(app: ElectronApplication): Promise<Page> {
  const page = await app.firstWindow();
  await page.waitForURL(ORIGIN, { timeout: scaledMs(120_000) });
  await page.locator("#root h1").waitFor({ timeout: scaledMs(60_000) });
  assert.ok(existsSync(join(root, "Relay-staging", ".tracker")), "the backend must run on the disposable workspace");
  return page;
}

/** Answers the quit dialog at Electron's dialog module and prints each question it was asked. */
async function answerQuitDialog(app: ElectronApplication, button: "Quit" | "Cancel"): Promise<void> {
  await app.evaluate(({ dialog }, { answer, marker }) => {
    dialog.showMessageBox = (async (_window: unknown, options: Electron.MessageBoxOptions) => {
      process.stdout.write(`${marker}${options.message}\n`);
      return { response: options.buttons?.indexOf(answer) ?? -1, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
  }, { answer: button, marker: QUESTION });
}

/** Holds the quit dialog open until answerHeldDialog, printing its question. */
async function holdQuitDialog(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ dialog }, marker) => {
    dialog.showMessageBox = (async (_window: unknown, options: Electron.MessageBoxOptions) => {
      process.stdout.write(`${marker}${options.message}\n`);
      const answer = await new Promise<string>(resolve => { Object.assign(globalThis, { relayAnswerHeldDialog: resolve }); });
      return { response: options.buttons?.indexOf(answer) ?? -1, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
  }, QUESTION);
}

async function answerHeldDialog(app: ElectronApplication, button: "Quit" | "Cancel"): Promise<void> {
  await app.evaluate((_electron, answer) => { (globalThis as unknown as { relayAnswerHeldDialog: (answer: string) => void }).relayAnswerHeldDialog(answer); }, button);
}

function command(pid: number): string {
  return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).trim();
}

/** Quits, answering Quit, and returns the questions the shell asked over the app's life. */
async function quitWithoutOrphans(app: ElectronApplication, backend: boolean): Promise<string[]> {
  const main = app.process().pid;
  assert.ok(main !== undefined);
  const tree = descendants(main);
  if (backend) assert.ok(tree.some(pid => command(pid).includes(join(checkout.generation, "relay-backend.js"))));
  const exited = new Promise<number | null>(resolve => { app.process().once("exit", code => { resolve(code); }); });
  await answerQuitDialog(app, "Quit");
  await app.evaluate(({ app: electron }) => { electron.quit(); });
  assert.equal(await exited, 0);
  await vi.waitFor(() => { assert.deepEqual([main, ...tree].filter(alive), []); }, { timeout: scaledMs(30_000) });
  return questions.get(app) ?? [];
}

// Drives the real Electron shell on the staging profile ports over a disposable signed-out workspace.
describe.skipIf(process.platform !== "darwin")("Electron shell", { timeout: scaledMs(300_000) }, () => {
  beforeAll(async () => { checkout = await electronCheckout(); }, scaledMs(120_000));
  afterAll(() => { rmSync(checkout.root, { recursive: true, force: true }); });
  beforeEach(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), "relay-electron-"));
    mkdirSync(join(root, "Relay-staging"), { mode: 0o700 });
    opened = [];
  });
  afterEach(async () => {
    for (const child of opened) if (child.exitCode === null) child.kill("SIGKILL");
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
    await quitWithoutOrphans(app, true);
  });

  it("asks once before quitting when it cannot confirm no run is active, and Cancel keeps Relay running", async () => {
    const app = await launch();
    await dashboard(app);
    const backend = await backendPid(app);
    await answerQuitDialog(app, "Cancel");
    await app.evaluate(({ app: electron }) => { electron.quit(); });
    const unconfirmed = "Relay could not confirm that no run is active.";
    await vi.waitFor(() => { assert.deepEqual(questions.get(app), [unconfirmed]); });
    await new Promise(resolve => { setTimeout(resolve, 1000); });
    assert.ok(alive(backend));
    assert.equal(app.process().exitCode, null);
    assert.deepEqual(await quitWithoutOrphans(app, true), [unconfirmed, unconfirmed]);
  });

  it("focuses the first window when Relay is launched again", async () => {
    const app = await launch();
    await dashboard(app);
    await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].minimize(); });
    const executable = await app.evaluate(() => process.execPath);
    const second = spawn(executable, [checkout.main, `--user-data-dir=${join(root, "electron")}`],
      { cwd: checkout.root, env: environment(), stdio: "ignore" });
    assert.equal(await new Promise(resolve => { second.once("exit", resolve); }), 0);
    await vi.waitFor(async () => {
      assert.deepEqual(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
        .map(window => ({ minimized: window.isMinimized(), focused: window.isFocused() }))), [{ minimized: false, focused: true }]);
    }, { timeout: scaledMs(10_000) });
    await quitWithoutOrphans(app, true);
  });

  it("shows the boot log path when the backend crashes and leaves neither its workers nor its browser", async () => {
    const app = await launch({ browser: true });
    const page = await dashboard(app);
    const backend = await backendPid(app);
    const tree = await vi.waitFor(() => {
      const found = descendants(backend);
      const commands = found.map(command);
      assert.ok(commands.includes("/bin/sleep 600") && commands.some(line => /chrom/iu.test(line)),
        `backend ${String(backend)} descendants: ${JSON.stringify(commands)}`);
      return found;
    }, { timeout: scaledMs(60_000) });
    process.kill(backend, "SIGKILL");
    await page.getByText("The backend stopped unexpectedly.").waitFor({ timeout: scaledMs(30_000) });
    await page.getByText(`Boot log: ${join(root, "electron", "backend.log")}`).waitFor();
    await vi.waitFor(() => { assert.deepEqual([backend, ...tree].filter(alive), []); }, { timeout: scaledMs(30_000) });
    await quitWithoutOrphans(app, false);
  });

  it("shows the boot log path when the backend crashes while the quit question is open, and Cancel keeps the window", async () => {
    const app = await launch();
    const page = await dashboard(app);
    const backend = await backendPid(app);
    await holdQuitDialog(app);
    await app.evaluate(({ app: electron }) => { electron.quit(); });
    await vi.waitFor(() => { assert.equal(questions.get(app)?.length, 1); });
    process.kill(backend, "SIGKILL");
    await page.getByText("The backend stopped unexpectedly.").waitFor({ timeout: scaledMs(30_000) });
    await page.getByText(`Boot log: ${join(root, "electron", "backend.log")}`).waitFor();
    assert.equal(app.process().exitCode, null);
    await answerHeldDialog(app, "Cancel");
    await new Promise(resolve => { setTimeout(resolve, 1000); });
    assert.equal(app.process().exitCode, null);
    await quitWithoutOrphans(app, false);
  });

  it("shows the boot log path when the backend fails to stop after Quit is confirmed, then quits", async () => {
    const app = await launch({ failStop: true });
    const page = await dashboard(app);
    await answerQuitDialog(app, "Quit");
    await app.evaluate(({ app: electron }) => { electron.quit(); });
    await page.getByText("The backend did not stop cleanly.").waitFor({ timeout: scaledMs(30_000) });
    await page.getByText(`Boot log: ${join(root, "electron", "backend.log")}`).waitFor();
    assert.equal(app.process().exitCode, null);
    assert.deepEqual(await quitWithoutOrphans(app, false), ["Relay could not confirm that no run is active."]);
  });

  it("asks the unknown-state question when the lifecycle read stalls, then quits on the next Quit", async () => {
    const app = await launch();
    const page = await dashboard(app);
    await page.evaluate(async () => { await fetch("/api/v1/application-lifecycle", { headers: { "x-relay-session": "stalled-read-probe" } }); });
    await app.evaluate(({ session }) => {
      const stalled = globalThis as unknown as { stalledReads: number };
      stalled.stalledReads = 0;
      session.defaultSession.fetch = async () => { stalled.stalledReads += 1; return await new Promise<never>(() => undefined); };
    });
    await answerQuitDialog(app, "Cancel");
    await app.evaluate(({ app: electron }) => { electron.quit(); });
    const unconfirmed = "Relay could not confirm that no run is active.";
    await vi.waitFor(() => { assert.deepEqual(questions.get(app), [unconfirmed]); }, { timeout: scaledMs(15_000) });
    assert.equal(await app.evaluate(() => (globalThis as unknown as { stalledReads: number }).stalledReads), 1);
    assert.deepEqual(await quitWithoutOrphans(app, true), [unconfirmed, unconfirmed]);
  });

  it("shows the backend's start failure when its port is taken", async () => {
    const server = createServer();
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(3941, "127.0.0.1", resolve); });
    try {
      const app = await launch();
      const page = await app.firstWindow();
      await page.getByText("A required local port is already in use.").waitFor({ timeout: scaledMs(120_000) });
      await page.getByText(`Boot log: ${join(root, "electron", "backend.log")}`).waitFor();
      await quitWithoutOrphans(app, false);
    } finally { await new Promise(resolve => { server.close(resolve); }); }
  });

  it("shows the spawn failure and still quits when Node is not on PATH", async () => {
    const app = await launch({ path: "/usr/bin:/bin" });
    const page = await app.firstWindow();
    await page.getByText("The backend could not start: spawn node ENOENT").waitFor({ timeout: scaledMs(30_000) });
    await page.getByText(`Boot log: ${join(root, "electron", "backend.log")}`).waitFor();
    assert.deepEqual(await quitWithoutOrphans(app, false), []);
  });
});
