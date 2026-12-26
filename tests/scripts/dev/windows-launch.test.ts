import type { SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { launchDashboard } from "../../../scripts/dev/dashboard.js";
import { runNode } from "../../../scripts/dev/seeded.js";
import { dashboardProcesses, haltDashboard, launch } from "../../../scripts/profiles/headless-copy-signin.js";
import { LAUNCHER_STOP_MS } from "../../../src/backend/app/bootstrap/stop-limit.js";
import { runtimeProfiles } from "../../../src/models/config/define-runtime-isolation.js";
import { spawnBrowserLauncher } from "../../../src/backend/runtime/browser/windows-browser.js";
import { forceLauncherStop } from "../../../scripts/dev/launcher-stop.js";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn<(_command: string, _args: readonly string[], _options: SpawnOptions) => Child>(),
  create: vi.fn(), release: vi.fn(), unlock: vi.fn(),
}));
vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(), spawn: mocks.spawn }));
vi.mock("../../../src/backend/runtime/windows-job.js", async original => ({
  ...await original<typeof import("../../../src/backend/runtime/windows-job.js")>(), createWindowsJob: mocks.create,
}));

vi.mock("../../../scripts/dev/launcher-bind.js", () => ({ bindLauncherLock: async () => ({}), closeServer: mocks.unlock }));
vi.mock("../../../src/backend/app/config/windows-local-data.js", () => ({ existingWindowsLocalFolder: () => true }));
vi.mock("../../../src/backend/app/config/launch-workspace.js", async original => ({
  ...await original<typeof import("../../../src/backend/app/config/launch-workspace.js")>(),
  validateSeededLaunch: (value: unknown) => value, reserveSeededFolders: () => mocks.release,
}));

class Child extends EventEmitter {
  pid: number | undefined = 42;
  exitCode: number | null = null;
  signalCode = null;
  connected = false;
  stdio = [null, null, null, null, new PassThrough()];
  kill = vi.fn(() => true);
  finish() {
    this.exitCode = 0;
    this.emit("exit", 0, null);
    this.emit("close", 0, null);
  }
}

function fixture(platform = "win32") {
  const processes = dashboardProcesses(".", { branch: undefined, ports: runtimeProfiles.development, workspace: "." });
  vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
  const child = new Child();
  let closed = false;
  const close = vi.fn(() => {
    if (closed) return false;
    closed = true;
    return true;
  });
  mocks.create.mockReturnValue({ assign: vi.fn(), activeProcesses: () => 1, close, closed: () => closed });
  mocks.spawn.mockReturnValue(child);
  return { child, close, processes };
}

afterEach(() => {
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
  child.emit("error", error);
  child.emit("close", -1, null);
  await expect(done).rejects.toBe(error);
  expect(close).toHaveBeenCalledOnce();
  expect(child.kill).not.toHaveBeenCalled();
});

it("forces the job at one deadline and waits for exit even when its status is zero", async () => {
  vi.useFakeTimers();
  const { child, close, processes } = fixture();
  const backend = launch(processes, []);
  const stopped = haltDashboard(processes);
  const settled = vi.fn();
  void stopped.then(settled);
  await vi.advanceTimersByTimeAsync(LAUNCHER_STOP_MS);
  expect(close).toHaveBeenCalledOnce();
  expect(child.kill).toHaveBeenCalledTimes(1);
  expect(settled).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  child.finish();
  expect(await stopped).toBe(false);
  expect(await backend.closed).toBe(false);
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
  spawnBrowserLauncher("browser", []);
  const browser = mocks.spawn.mock.calls[1][2].env;
  expect(browser).toBeDefined();
  expect(Object.keys(browser ?? {}).some(key => key.toUpperCase() === "NODE_OPTIONS")).toBe(false);
});

it("holds the seeded folders and launcher port after the deadline until job and child closure", async () => {
  vi.useFakeTimers();
  vi.stubEnv("LOCALAPPDATA", "C:\\Synthetic");
  const { child, close } = fixture();
  const signals = new EventEmitter();
  const done = launchDashboard({
    profile: "development", signals, webArgs: [], writeError: vi.fn(),
    seeded: { storeDirectory: "synthetic", backendPort: 18001, lockPort: 18002, frontendPort: 18003 },
  });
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
