import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { text } from "node:stream/consumers";
import { finished } from "node:stream/promises";
import { afterEach, expect, it, vi } from "vitest";

const OWN_DATA = join(tmpdir(), "own-window");

it("keeps default Chromium user data inside Relay/electron under appData", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-app-data-"));
  const paths = new Map([["appData", root], ["userData", join(root, "Relay")]]);
  const app = {
    isPackaged: true, setName: vi.fn(), commandLine: { hasSwitch: () => false },
    getPath: (key: string) => paths.get(key), setPath: (key: string, path: string) => paths.set(key, path),
    requestSingleInstanceLock: () => false, exit: vi.fn(),
  };
  vi.doMock("electron", () => ({ app, BrowserWindow: vi.fn(), dialog: {} }));
  vi.doMock("../../electron/update/mac-updater.js", () => ({ UPDATE_READY_SWITCH: "trial" }));
  try {
    await import("../../electron/main.js");
    const expected = join(root, "Relay", "electron");
    expect(paths.get("userData")).toBe(expected);
    expect(existsSync(expected)).toBe(true);
    expect(app.exit).toHaveBeenCalledWith(0);
  } finally {
    vi.doUnmock("electron");
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  { title: "no profile", profile: undefined, folder: OWN_DATA },
  { title: "the production profile", profile: "production", folder: OWN_DATA },
  { title: "an empty profile", profile: "", folder: OWN_DATA },
  { title: "an unknown profile", profile: "prod", folder: OWN_DATA },
  { title: "a branch profile without a branch", profile: "branch:", folder: OWN_DATA },
  { title: "no user data folder", profile: "development", folder: "" },
  { title: "the installed app's user data folder", profile: "development", folder: join(tmpdir(), "Relay", "electron") },
])("refuses a checkout start with $title before it takes the lock or starts a backend", async ({ profile, folder }) => {
  vi.stubEnv("RELAY_RUNTIME_PROFILE", profile);
  const app = {
    isPackaged: false, setName: vi.fn(), commandLine: { hasSwitch: () => folder !== "", getSwitchValue: () => folder },
    getPath: () => tmpdir(), setPath: vi.fn(), requestSingleInstanceLock: vi.fn(), whenReady: vi.fn(), exit: vi.fn(),
  };
  const spawn = vi.fn();
  const written = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  vi.doMock("electron", () => ({ app, BrowserWindow: vi.fn(), dialog: {} }));
  vi.doMock("node:child_process", () => ({ spawn }));
  await import("../../electron/main.js");
  expect(written).toHaveBeenCalledWith(expect.stringContaining("npm run app"));
  expect(app.exit).toHaveBeenCalledExactlyOnceWith(1);
  for (const untouched of [app.setPath, app.requestSingleInstanceLock, app.whenReady, spawn]) expect(untouched).not.toHaveBeenCalled();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock("electron");
  vi.doUnmock("node:child_process");
  vi.doUnmock("node:fs");
  vi.doUnmock("../../src/models/config/secrets.js");
  vi.doUnmock("../../electron/update/mac-updater.js");
  vi.doUnmock("../../scripts/build/output-lock.js");
  vi.restoreAllMocks();
  vi.resetModules();
});

async function shell(failed = false, isPackaged = false, trialReady?: () => Promise<void>) {
  vi.stubEnv("RELAY_RUNTIME_PROFILE", "staging");
  const app = Object.assign(new EventEmitter(), {
    isPackaged, setName: vi.fn(), commandLine: { hasSwitch: (name: string) => name === "user-data-dir", getSwitchValue: () => tmpdir() },
    getPath: () => tmpdir(), getVersion: () => "1.0.0",
    requestSingleInstanceLock: () => true, exit: vi.fn(), whenReady: trialReady ?? (() => Promise.resolve()),
  });
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), pid: failed ? undefined : 12345, connected: true, send: vi.fn(), kill: vi.fn(),
  });
  const loadURL = vi.fn<(url: string) => void>();
  const question = vi.fn(async () => ({ response: 0 }));
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  const remove = vi.fn();
  const spawn = vi.fn(() => child);
  const generation = join(tmpdir(), "selected-generation");
  const pin = vi.fn(async (_dir: string, start: (path: string) => typeof child) => {
    const started = start(generation);
    if (failed) started.emit("error", new Error("spawn refused"));
    return { child: started, pin: "shell-pin" };
  });
  const fetch = vi.fn(async () => ({ ok: true, json: async (): Promise<unknown> => ({ targets: [] }) }));
  const onSendHeaders = vi.fn<(listener: (event: { url: string; requestHeaders: Record<string, string> }) => void) => void>();
  class Window extends EventEmitter {
    loadURL = loadURL;
    show = vi.fn();
    isDestroyed = () => false;
    webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler: vi.fn(), session: { fetch, webRequest: { onSendHeaders } },
    });
  }
  vi.doMock("electron", () => ({ app, BrowserWindow: Window, dialog: { showMessageBox: question } }));
  vi.doMock("../../src/models/config/secrets.js", () => ({ workerBootstrapEnvironment: () => ({}) }));
  vi.doMock("../../electron/update/mac-updater.js", () => ({
    UPDATE_READY_SWITCH: "trial", UPDATE_ROLLBACK_SWITCH: "rollback", macUpdateStartup: () => trialReady ? "trial" : "normal",
    MacUpdater: class {
      tryInstallOnQuit = vi.fn().mockResolvedValue(false);
      finishShutdown = vi.fn();
    },
  }));
  vi.doMock("node:child_process", () => ({ spawn }));
  const log = new PassThrough();
  vi.doMock("node:fs", () => ({ mkdirSync: vi.fn(), createWriteStream: () => log, rmSync: remove, realpathSync: (path: string) => path }));
  vi.doMock("../../scripts/build/output-lock.js", () => ({ currentGeneration: () => "initial", startPinned: pin }));
  await import("../../electron/main.js");
  await vi.waitFor(() => { expect(child.listenerCount("exit")).toBe(1); });
  return { app, child, question, loadURL, kill, pin, spawn, remove, generation, fetch, onSendHeaders, log };
}

it("waits for backend exit after a confirmed quit and a clean receipt", async () => {
  const { app, child } = await shell();
  app.emit("window-all-closed");
  await vi.waitFor(() => { expect(child.send).toHaveBeenCalledWith({ type: "relay-dashboard-stop" }); });
  child.emit("message", { type: "relay-dashboard-stopped", state: "clean" });
  expect(app.exit).not.toHaveBeenCalled();
  child.emit("exit", 0, null);
  await vi.waitFor(() => { expect(app.exit).toHaveBeenCalledExactlyOnceWith(0); });
});

it("starts the checkout sidecar from the locked selection and releases its pin on exit", async () => {
  const { child, spawn, pin, remove, generation } = await shell();
  expect(pin).toHaveBeenCalledOnce();
  expect(spawn).toHaveBeenCalledExactlyOnceWith("node", [join(generation, "relay-backend.js")], expect.objectContaining({ detached: true }));
  expect(remove).not.toHaveBeenCalled();
  child.emit("exit", 1, null);
  expect(remove).toHaveBeenCalledExactlyOnceWith("shell-pin", { force: true });
});

it("logs the reported backend failure and causes before exit while showing only the public reason", async () => {
  const { child, log, loadURL } = await shell();
  const reason = "A required local port is already in use.";
  child.emit("message", { type: "relay-dashboard-failed", reason, causes: [{ name: "Error", code: "EADDRINUSE" }] });
  child.emit("exit", 1, null);
  child.emit("close", 1, null);
  expect(await text(log)).toBe(`backend failed: ${reason}\nbackend cause: Error EADDRINUSE\nbackend exited with code 1\n`);
  const notice = decodeURIComponent(loadURL.mock.calls[1][0]);
  expect(notice).toContain(reason);
  expect(notice).not.toContain("EADDRINUSE");
});

it("prevents multiline IPC reasons from injecting log entries", async () => {
  const { child, log } = await shell();
  child.emit("message", { type: "relay-dashboard-failed", reason: "private-account\nprivate-path" });
  child.emit("exit", 1, null);
  child.emit("close", 1, null);
  expect(await text(log)).not.toContain("private");
});

it("reports a crash immediately and logs trailing output until the backend pipes close", async () => {
  const { child, log, loadURL } = await shell();
  child.emit("message", { type: "hrauto-dashboard-ready" });
  child.emit("exit", 1, null);
  expect(decodeURIComponent(loadURL.mock.calls[1][0])).toContain("The backend stopped unexpectedly.");
  expect(log.writableEnded).toBe(false);
  child.stdout.end("last output\n");
  await finished(child.stdout);
  child.stderr.end("last diagnostic\n");
  await finished(child.stderr);
  child.emit("close", 1, null);
  expect(log.writableEnded).toBe(true);
  expect(await text(log)).toBe("backend exited with code 1\nlast output\nlast diagnostic\n");
  expect(loadURL).toHaveBeenCalledTimes(2);
});

it("replays a spawn failure raised before the backend watcher attaches", async () => {
  const { loadURL, log } = await shell(true);
  expect(await text(log)).toBe("backend spawn failed\n");
  expect(loadURL).toHaveBeenCalledTimes(2);
  expect(decodeURIComponent(loadURL.mock.calls[1][0])).toContain("The backend could not start: spawn refused");
});

it("shows the backend stop notice while the app starts", async () => {
  const { INCOMPLETE_STOP_NOTICE } = await import("../../src/backend/app/bootstrap/stop-limit.js");
  const { child, loadURL } = await shell();
  child.stderr.write(`${INCOMPLETE_STOP_NOTICE}\n`);
  await vi.waitFor(() => { expect(loadURL).toHaveBeenCalledTimes(2); });
  expect(decodeURIComponent(loadURL.mock.calls[1][0])).toContain(INCOMPLETE_STOP_NOTICE);
  child.emit("exit", 1, null);
});

it("says it is saving a backup while a start makes up the one the last quit missed", async () => {
  const { child, loadURL } = await shell();
  child.stderr.write("[dashboard] another line\n[dashboard] finishing the last quit-time backup.\n");
  await vi.waitFor(() => { expect(loadURL).toHaveBeenCalledTimes(2); });
  expect(decodeURIComponent(loadURL.mock.calls[0][0])).toContain("Relay is starting");
  expect(decodeURIComponent(loadURL.mock.calls[1][0])).toContain("Relay is saving a backup");
  child.emit("exit", 1, null);
});

it("releases a failed spawn without waiting for an exit event", async () => {
  const { app, remove, child } = await shell(true);
  expect(remove).toHaveBeenCalledWith("shell-pin", { force: true });
  app.emit("window-all-closed");
  await vi.waitFor(() => { expect(app.exit).toHaveBeenCalledWith(0); });
  expect(child.send).not.toHaveBeenCalled();
});

it.each([0, 1])("reaps the backend group after exit code %i", async code => {
  const { child, kill } = await shell();
  if (code === 0) child.emit("message", { type: "relay-dashboard-stopped", state: "clean" });
  child.emit("exit", code, null);
  expect(kill).toHaveBeenCalledExactlyOnceWith(-12345, "SIGKILL");
});

it("asks about unknown activity when no backend session can report a count", async () => {
  const { app, question, child } = await shell();
  app.emit("window-all-closed");
  await vi.waitFor(() => { expect(question).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    type: "question", message: "Quit Relay?", detail: "Relay cannot tell if a run is in progress. If one is, it stops after its current step.", defaultId: 1,
  })); });
  child.emit("exit", 1, null);
});

it("uses the installed sidecar without pinning or rebuilding checkout resources", async () => {
  const previous = Object.getOwnPropertyDescriptor(process, "resourcesPath");
  const resources = join(tmpdir(), "installed-resources");
  Object.defineProperty(process, "resourcesPath", { configurable: true, value: resources });
  try {
    const { spawn, pin, child } = await shell(false, true);
    expect(pin).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledExactlyOnceWith(join(resources, "node", "bin", "node"), [join("initial", "relay-backend.js")],
      expect.objectContaining({ cwd: join(resources, "relay"), env: {} }));
    child.emit("exit", 1, null);
  } finally {
    if (previous) Object.defineProperty(process, "resourcesPath", previous);
    else Reflect.deleteProperty(process, "resourcesPath");
  }
});

it.each([
  { targets: [], detail: undefined },
  { targets: [{}, {}], detail: "A run is in progress. It stops after its current step." },
  { targets: null, detail: "Relay cannot tell if a run is in progress. If one is, it stops after its current step." },
])("checks active runs before quitting with targets $targets", async ({ targets, detail }) => {
  const { app, child, question, fetch, onSendHeaders } = await shell();
  const origin = "http://127.0.0.1:3938";
  child.stdout.write("dashboard BFF listening on 127.0.0.1:3938\n");
  child.emit("message", { type: "hrauto-dashboard-ready" });
  onSendHeaders.mock.calls[0][0]({ url: origin, requestHeaders: { "X-Relay-Session": "fixture-session" } });
  fetch.mockResolvedValue({ ok: true, json: async () => ({ targets }) });
  app.emit("window-all-closed");
  await vi.waitFor(() => { expect(child.send).toHaveBeenCalledOnce(); });
  expect(fetch).toHaveBeenCalledWith(origin + "/api/v1/application-lifecycle?quit=1", { headers: { "x-relay-session": "fixture-session" } });
  if (detail === undefined) expect(question).not.toHaveBeenCalled();
  else expect(question).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ detail }));
  child.emit("exit", 1, null);
});

it.each([
  { answer: "Keep working", response: 1, stops: 0 },
  { answer: "Quit anyway", response: 0, stops: 1 },
])("names the run whose save record is damaged and follows $answer", async ({ response, stops }) => {
  const { app, child, question, fetch, onSendHeaders } = await shell();
  const runId = "00000000-0000-4000-8000-000000000001";
  question.mockResolvedValue({ response });
  child.stdout.write("dashboard BFF listening on 127.0.0.1:3938\n");
  child.emit("message", { type: "hrauto-dashboard-ready" });
  onSendHeaders.mock.calls[0][0]({ url: "http://127.0.0.1:3938", requestHeaders: { "X-Relay-Session": "fixture-session" } });
  fetch.mockResolvedValue({ ok: true, json: async () => ({ unreadableWriteRunId: runId }) });
  app.emit("window-all-closed");
  await vi.waitFor(() => { expect(question).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    type: "warning", message: `Could not quit. The save record for run ${runId} is damaged.`,
    detail: "If you quit, Relay cannot open this workspace again until the record is repaired.",
    buttons: ["Quit anyway", "Keep working"], defaultId: 1, cancelId: 1,
  }); });
  await vi.waitFor(() => { expect(child.send).toHaveBeenCalledTimes(stops); });
  expect(app.exit).not.toHaveBeenCalled();
  child.emit("exit", 1, null);
  expect(app.exit).not.toHaveBeenCalled();
  await vi.waitFor(() => {
    app.emit("window-all-closed");
    expect(app.exit).toHaveBeenCalledExactlyOnceWith(0);
  });
  expect(question).toHaveBeenCalledOnce();
  expect(child.send).toHaveBeenCalledTimes(stops);
});

it("pauses the backend group only at the force deadline and reports an unavailable browser census", async () => {
  const { app, child, kill, log } = await shell();
  const written = vi.spyOn(log, "write");
  vi.useFakeTimers();
  try {
    app.emit("window-all-closed");
    await vi.advanceTimersByTimeAsync(299_999);
    expect(child.send).toHaveBeenCalledOnce();
    expect(kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(kill).toHaveBeenCalledExactlyOnceWith(-12345, "SIGSTOP");
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    child.emit("exit", null, "SIGKILL");
    expect(written).toHaveBeenCalledWith(JSON.stringify({ code: "BROWSER_CLOSURE_UNPROVED", pid: 12345 }) + "\n");
  } finally {
    vi.useRealTimers();
  }
});

it.each([false, true])("drains once on trial SIGTERM after readiness with a pending quit confirmation: %s", async pendingQuit => {
  const platform = process.platform;
  const resources = Object.getOwnPropertyDescriptor(process, "resourcesPath");
  const before = process.listeners("SIGTERM");
  const handlers = () => process.listeners("SIGTERM").filter(listener => !before.includes(listener));
  Object.defineProperty(process, "platform", { value: "darwin" });
  Object.defineProperty(process, "resourcesPath", { configurable: true, value: join(tmpdir(), "trial-resources") });
  try {
    let earlyHandlers: number | undefined;
    const { app, child, kill, question } = await shell(false, true, async () => { earlyHandlers = handlers().length; });
    expect(earlyHandlers).toBe(0);
    vi.useFakeTimers();
    const confirmation = Promise.withResolvers<{ response: number }>();
    if (pendingQuit) {
      question.mockReturnValueOnce(confirmation.promise);
      app.emit("window-all-closed");
      await vi.advanceTimersByTimeAsync(0);
      expect(question).toHaveBeenCalledOnce();
      expect(child.send).not.toHaveBeenCalled();
    }
    expect(handlers()).toHaveLength(1);
    handlers()[0]("SIGTERM");
    expect(handlers()).toHaveLength(1);
    handlers()[0]("SIGTERM");
    expect(child.send).toHaveBeenCalledExactlyOnceWith({ type: "relay-dashboard-stop" });
    confirmation.resolve({ response: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(question).toHaveBeenCalledTimes(pendingQuit ? 1 : 0);
    expect(child.send).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(1);
    child.emit("message", { type: "relay-dashboard-stopped", state: "clean" });
    expect(app.exit).not.toHaveBeenCalled();
    child.emit("exit", 0, null);
    expect(vi.getTimerCount()).toBe(0);
    expect(kill).toHaveBeenCalledExactlyOnceWith(-12345, "SIGKILL");
    await vi.waitFor(() => { expect(app.exit).toHaveBeenCalledExactlyOnceWith(1); });
  } finally {
    vi.useRealTimers();
    for (const listener of handlers()) process.removeListener("SIGTERM", listener);
    Object.defineProperty(process, "platform", { value: platform });
    if (resources) Object.defineProperty(process, "resourcesPath", resources);
    else Reflect.deleteProperty(process, "resourcesPath");
  }
});
