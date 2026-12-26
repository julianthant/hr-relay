import type { ChildProcessModule, SpawnOptions } from "../../support/helpers/owned-child.js";
import { EventEmitter } from "node:events";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { launchDashboard } from "../../../scripts/dev/dashboard.js";
import { runNode, runSeededDashboard } from "../../../scripts/dev/seeded.js";
import { dashboardProcesses, haltDashboard, launch } from "../../../scripts/profiles/headless-copy-signin.js";
import { LAUNCHER_STOP_MS } from "../../../src/backend/app/bootstrap/stop-limit.js";
import { runtimeProfiles } from "../../../src/models/config/define-runtime-isolation.js";
import { forceLauncherStop } from "../../../scripts/dev/launcher-stop.js";

const seeded = { storeDirectory: "synthetic", backendPort: 18001, lockPort: 18002, frontendPort: 18003 };
const mocks = vi.hoisted(() => ({
  spawn: vi.fn<(_command: string, _args: readonly string[], _options: SpawnOptions) => Child>(),
  git: vi.fn(), marker: vi.fn(), workspace: vi.fn(), create: vi.fn(), release: vi.fn(), unlock: vi.fn(),
}));
vi.mock("node:child_process", async original => ({ ...await original<ChildProcessModule>(), spawn: mocks.spawn, spawnSync: mocks.git }));
vi.mock("../../../src/backend/runtime/windows-job.js", async original => ({
  ...await original<typeof import("../../../src/backend/runtime/windows-job.js")>(), createWindowsJob: mocks.create,
}));

vi.mock("../../../scripts/dev/launcher-bind.js", () => ({ bindLauncherLock: async () => ({}), closeServer: mocks.unlock }));
vi.mock("../../../src/backend/app/config/windows-local-data.js", () => ({ existingWindowsLocalFolder: () => true }));
vi.mock("../../../src/backend/app/config/launch-workspace.js", async original => ({
  ...await original<typeof import("../../../src/backend/app/config/launch-workspace.js")>(),
  validateSeededLaunch: (value: unknown) => value, reserveSeededFolders: () => mocks.release,
}));

vi.mock("../../../src/backend/app/bootstrap/stop-limit.js", async original => ({
  ...await original<typeof import("../../../src/backend/app/bootstrap/stop-limit.js")>(), noteIncompleteStop: mocks.marker,
}));
vi.mock("../../../src/backend/app/bootstrap/workspace-stop.js", () => ({ noteWorkspaceStop: mocks.workspace }));

class Child extends EventEmitter {
  pid: number | undefined = 42;
  exitCode: number | null = null;
  signalCode = null;
  connected = false;
  send = vi.fn();
  stdio = [null, null, null, null, new PassThrough()];
  unref = vi.fn();
  kill = vi.fn(() => true);
  finish() {
    this.exitCode = 0;
    this.emit("exit", 0, null);
    this.emit("close", 0, null);
  }
}

function fixture(platform = "win32") {
  const signals = new EventEmitter();
  vi.stubEnv("LOCALAPPDATA", "C:\\Synthetic");
  vi.stubGlobal("process", Object.create(process, {
    platform: { value: platform }, exitCode: { value: undefined, writable: true },
    on: { value: signals.on.bind(signals) }, once: { value: signals.once.bind(signals) },
    off: { value: signals.off.bind(signals) }, removeListener: { value: signals.removeListener.bind(signals) },
  }));
  const child = new Child();
  let closed = false;
  const close = vi.fn(() => {
    if (closed) return false;
    closed = true;
    return true;
  });
  mocks.create.mockReturnValue({ assign: vi.fn(), activeProcesses: () => 1, close, closed: () => closed });
  mocks.spawn.mockReturnValue(child);
  return { child, close, signals, get processes() {
    return dashboardProcesses(".", { branch: undefined, ports: runtimeProfiles.development, workspace: "." });
  } };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

function prepare(env: NodeJS.ProcessEnv = {}) {
  return runNode([], { cwd: ".", env, signal: new AbortController().signal });
}

it("reports the first Windows job close failure even after a successful retry", async () => {
  const { child, close } = fixture();
  const first = new Error("first close");
  close.mockImplementationOnce(() => { throw first; });
  const done = prepare();
  child.finish();
  await expect(done).rejects.toBe(first);
  expect(close).toHaveBeenCalledTimes(2);
});

it("holds the caller through persistent close failure and retains the job for another stop", async () => {
  const { child, close, processes } = fixture();
  const first = new Error("first close");
  close.mockImplementationOnce(() => { throw first; }).mockImplementationOnce(() => { throw new Error("retry"); });
  const backend = launch(processes, []);
  const errors: Error[] = [];
  child.on("error", (error: Error) => errors.push(error));
  const settled = vi.fn();
  void backend.closed.then(settled);
  child.finish();
  await Promise.resolve();
  expect(errors[0]).toBe(first);
  expect(close).toHaveBeenCalledTimes(2);
  expect(settled).not.toHaveBeenCalled();
  await forceLauncherStop([backend.child], undefined, {}, vi.fn());
  expect(settled).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledTimes(3);
  expect(await backend.closed).toBe(false);
});

it("retries a failed forced close without releasing a running preparation", async () => {
  const { child, close } = fixture();
  close.mockImplementationOnce(() => { throw new Error("job busy"); });
  const first = new Error("pipe failed");
  const done = prepare();
  child.emit("error", first);
  expect(close).toHaveBeenCalledTimes(2);
  child.finish();
  await expect(done).rejects.toBe(first);
});

it("stops a failed preparation once and waits through later errors for exit", async () => {
  const { child, close } = fixture();
  const failed = vi.fn();
  const done = prepare().catch(failed);
  const first = new Error("gate failed");
  child.emit("error", first);
  child.emit("error", new Error("second error"));
  await Promise.resolve();
  expect(close).toHaveBeenCalledTimes(1);
  expect(failed).not.toHaveBeenCalled();
  child.finish();
  await done;
  expect(failed).toHaveBeenCalledWith(first);
});

it("finishes a Windows spawn failure without waiting for a nonexistent exit", async () => {
  const { child, close } = fixture();
  child.pid = undefined;
  const done = prepare();
  const error = new Error("spawn failed");
  const settled = vi.fn();
  void done.then(settled, settled);
  child.emit("error", error);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(settled).not.toHaveBeenCalled();
  child.emit("close", -1, null);
  await expect(done).rejects.toBe(error);
  expect(close).toHaveBeenCalledOnce();
  expect(child.kill).not.toHaveBeenCalled();
});

it.each(["exit", "later interrupt"])("waits after one successful force for a zero-status exit or escalation via %s", async end => {
  vi.useFakeTimers();
  const { child, close, processes, signals } = fixture();
  const backend = launch(processes, []);
  const stopped = haltDashboard(processes);
  const settled = vi.fn();
  void stopped.then(settled);
  vi.advanceTimersByTime(LAUNCHER_STOP_MS);
  if (end === "later interrupt") signals.emit("SIGINT");
  await vi.advanceTimersByTimeAsync(0);
  expect(close).toHaveBeenCalledOnce();
  expect(child.kill).toHaveBeenCalledTimes(1);
  expect(settled).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  if (end === "exit") child.finish();
  else signals.emit("SIGINT");
  expect(await stopped).toBe(false);
  expect(await backend.closed).toBe(false);
  expect(signals.listenerCount("SIGINT")).toBe(0);
  expect(close).toHaveBeenCalledOnce();
  if (end !== "exit") child.finish();
});

it.each([["darwin", true], ["win32", false]] as const)("handles a late error followed by successful exit on %s", async (platform, expected) => {
  const { child, processes } = fixture(platform);
  launch(processes, []);
  const stopped = haltDashboard(processes);
  child.emit("error", new Error("late"));
  child.finish();
  expect(await stopped).toBe(expected);
});

it("removes every case of inherited Node options from Windows development and browser launches", async () => {
  const { child } = fixture();
  const env = { NODE_OPTIONS: "--require=bad", Node_Options: "--import=bad", PATH: "kept" };
  const done = prepare(env);
  expect(mocks.spawn.mock.calls[0][2].env).toEqual({ PATH: "kept" });
  child.finish();
  await done;
  vi.stubEnv("Node_Options", "--import=bad");
  const { spawnBrowserLauncher } = await import("../../../src/backend/runtime/browser/windows-browser.js");
  spawnBrowserLauncher("browser", []);
  const browser = mocks.spawn.mock.calls[1][2].env;
  expect(browser).toBeDefined();
  expect(Object.keys(browser ?? {}).some(key => key.toUpperCase() === "NODE_OPTIONS")).toBe(false);
});

it("holds the seeded folders and launcher port after the deadline until job and child closure", async () => {
  vi.useFakeTimers();
  const { child, close } = fixture();
  const signals = new EventEmitter();
  const done = launchDashboard({ profile: "development", signals, webArgs: [], writeError: vi.fn(), seeded });
  await Promise.resolve();
  expect(mocks.spawn).toHaveBeenCalledOnce();
  signals.emit("SIGTERM");
  await vi.advanceTimersByTimeAsync(LAUNCHER_STOP_MS);
  expect(close).toHaveBeenCalledOnce();
  expect(mocks.release).not.toHaveBeenCalled();
  expect(mocks.unlock).not.toHaveBeenCalled();
  child.finish();
  expect(await done).toBe(1);
  expect(mocks.release).toHaveBeenCalledOnce();
  expect(mocks.unlock).toHaveBeenCalledOnce();
});

it.each(["before", "after"])("delivers one connected IPC callback on disconnect %s exit", async order => {
  const { spawnDevelopmentChild, onDevelopmentChildClose } = await import("../../../scripts/dev/windows-launch.js");
  const { child } = fixture();
  child.connected = true;
  const owned = spawnDevelopmentChild("node", [], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
  const done = vi.fn();
  onDevelopmentChildClose(owned, done);
  if (order === "before") child.emit("disconnect");
  expect(done).not.toHaveBeenCalled();
  child.exitCode = 7;
  child.emit("exit", 7, null);
  if (order === "after") {
    expect(done).not.toHaveBeenCalled();
    child.emit("disconnect");
  }
  child.emit("close", 7, null);
  expect(done).toHaveBeenCalledExactlyOnceWith(7, null);
});

it("retries before an unobserved job error can throw and retires the closed owner", async () => {
  const { spawnDevelopmentChild, forceDevelopmentChild } = await import("../../../scripts/dev/windows-launch.js");
  const { child, close } = fixture();
  const first = new Error("first failure");
  close.mockImplementationOnce(() => { throw first; });
  const owned = spawnDevelopmentChild("node", [], {});
  expect(() => child.finish()).toThrow(first);
  expect(close).toHaveBeenCalledTimes(2);
  forceDevelopmentChild(owned);
  expect(close).toHaveBeenCalledTimes(2);
});

it("retires a no-PID job without a close subscriber", async () => {
  const { spawnDevelopmentChild, forceDevelopmentChild } = await import("../../../scripts/dev/windows-launch.js");
  const { child, close } = fixture();
  child.pid = undefined;
  const owned = spawnDevelopmentChild("node", [], {});
  child.emit("error", new Error("spawn failed"));
  child.emit("close", -1, null);
  forceDevelopmentChild(owned);
  expect(close).toHaveBeenCalledOnce();
  expect(child.kill).not.toHaveBeenCalled();
});

function permanentFailure() {
  vi.useFakeTimers();
  const setup = fixture();
  setup.close.mockImplementation(() => { throw new Error("handle busy"); });
  return setup;
}

it.each(["deadline", "second interrupt"])("ends an incomplete seeded dashboard stop at the %s and keeps its files", async end => {
  const { child, close } = permanentFailure();
  const signals = new EventEmitter();
  const writeError = vi.fn();
  const done = launchDashboard({ profile: "development", signals, webArgs: [], writeError, seeded });
  await Promise.resolve();
  signals.emit("SIGINT");
  child.finish();
  expect(close).toHaveBeenCalledTimes(2);
  expect(mocks.unlock).not.toHaveBeenCalled();
  if (end === "deadline") await vi.advanceTimersByTimeAsync(LAUNCHER_STOP_MS);
  else signals.emit("SIGINT");
  expect(await done).toBe(124);
  expect(close).toHaveBeenCalledTimes(4);
  expect(writeError).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/stop incomplete.*seeded folders.*\n$/iu));
  expect(mocks.marker).toHaveBeenCalledOnce();
  expect(mocks.release).not.toHaveBeenCalled();
  expect(mocks.unlock).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["deadline", "interrupt", "deadline interrupted"])("records an incomplete headless workspace stop at the %s", async end => {
  const { child, close, processes, signals } = permanentFailure();
  const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const backend = launch(processes, [], true);
  const stopped = haltDashboard(processes);
  child.finish();
  if (end !== "interrupt") vi.advanceTimersByTime(LAUNCHER_STOP_MS);
  if (end !== "deadline") signals.emit("SIGINT");
  expect(await stopped).toBe(false);
  expect(await backend.closed).toBe(false);
  expect(close).toHaveBeenCalledTimes(4);
  expect(mocks.workspace).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/stop incomplete.*profile files/iu));
  expect(vi.getTimerCount()).toBe(0);
});

it("cleans up when the seeded server receives IPC stop before the same console interrupt", async () => {
  const { child, signals, close } = fixture();
  Object.defineProperty(process, "argv", { value: ["node", "serve", "bundle", JSON.stringify(seeded), "development"] });
  Object.defineProperty(process, "connected", { value: false });
  const done = import("../../../scripts/dev/seeded-serve.js");
  await vi.waitFor(() => expect(signals.listenerCount("message")).toBe(1));
  signals.emit("message", "stop");
  expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  signals.emit("SIGINT");
  expect(close).not.toHaveBeenCalled();
  child.finish();
  await done;
  expect(process.exitCode).toBe(0);
  expect(mocks.release).toHaveBeenCalledOnce();
  expect(mocks.marker).not.toHaveBeenCalled();
});

it("ends the outer seeded server step on the second console interrupt", async () => {
  const { child, signals, close } = fixture();
  const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  child.connected = true;
  const controller = new AbortController();
  signals.on("SIGINT", () => controller.abort());
  const done = runNode([], { cwd: ".", env: {}, signal: controller.signal, ipc: true });
  signals.emit("SIGINT");
  expect(child.send).toHaveBeenCalledExactlyOnceWith("stop");
  expect(close).not.toHaveBeenCalled();
  signals.emit("SIGINT");
  await expect(done).rejects.toThrow("seeded-stop-incomplete");
  expect(close).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/stop incomplete.*seeded folders/iu));
});

it("ends failed seeded preparation at its only deadline with the temporary files retained", async () => {
  const { child, close } = permanentFailure();
  const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const failed = vi.fn();
  const done = prepare().catch(failed);
  child.finish();
  await vi.advanceTimersByTimeAsync(LAUNCHER_STOP_MS - 1);
  expect(failed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await done;
  expect(failed).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledTimes(4);
  expect(mocks.marker).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/stop incomplete.*seeded folders/iu));
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps the real temporary store on a second interrupt during seeded preparation", async () => {
  const { child, signals } = permanentFailure();
  const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  mocks.git.mockReturnValueOnce({ status: 0, stdout: "." });
  const done = runSeededDashboard({ branch: "development", profile: "development", scenario: "everyday" });
  const store = mocks.spawn.mock.calls[0][1].at(-1);
  if (!store || basename(store) !== "store" || dirname(dirname(store)) !== realpathSync(tmpdir()) || !basename(dirname(store)).startsWith("relay-seeded-")) {
    throw new Error("expected temporary seed");
  }
  try {
    signals.emit("SIGINT");
    expect(child.kill).toHaveBeenCalledOnce();
    signals.emit("SIGINT");
    expect(child.unref).toHaveBeenCalledOnce();
    await done;
    expect(process.exitCode).toBe(124);
    expect(write).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/stop incomplete.*seeded folders/iu));
    expect(existsSync(store)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    rmSync(dirname(store), { recursive: true, force: true });
  }
});

it("delivers the saved close callback only once after the retry closes the job", async () => {
  const { spawnDevelopmentChild, onDevelopmentChildClose, forceDevelopmentChild } = await import("../../../scripts/dev/windows-launch.js");
  const { child, close } = fixture();
  const failed = () => { throw new Error("busy"); };
  close.mockImplementationOnce(failed).mockImplementationOnce(failed);
  const owned = spawnDevelopmentChild("node", [], {});
  child.on("error", vi.fn());
  const done = vi.fn();
  onDevelopmentChildClose(owned, done);
  child.finish();
  expect(done).not.toHaveBeenCalled();
  forceDevelopmentChild(owned);
  forceDevelopmentChild(owned);
  expect(done).toHaveBeenCalledExactlyOnceWith(0, null);
  expect(close).toHaveBeenCalledTimes(3);
});
