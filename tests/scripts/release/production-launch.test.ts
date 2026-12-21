import { EventEmitter } from "node:events";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { backendBundle, watchReleaseController } from "../../../scripts/dev/relay-start.js";
import { releaseLaunch } from "../../../scripts/release/production-launch.js";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  spawnSync: vi.fn(),
  execFileSync: vi.fn(),
  sleep: vi.fn<(ms: number) => Promise<void>>(),
  elapsed: 0,
}));
vi.mock("node:child_process", async original => ({
  ...await original<Record<string, unknown>>(), spawn: mocks.spawn, spawnSync: mocks.spawnSync, execFileSync: mocks.execFileSync,
}));
vi.mock("node:timers/promises", async original => ({ ...await original<Record<string, unknown>>(), setTimeout: mocks.sleep }));
vi.mock("../../../src/rules/time/clock.js", async original => {
  const clock = await original<typeof import("../../../src/rules/time/clock.js")>();
  return { ...clock, systemClock: { ...clock.systemClock, monotonicMs: () => mocks.elapsed } };
});
vi.mock("../../../scripts/release/production-session.js", () => ({ openProductionSession: async () => ({ proof: "synthetic" }) }));

const generation = "a".repeat(64);
const checkout = "/synthetic-release";
const target = { commit: "b".repeat(40), tree: "c".repeat(40), approvedTree: "c".repeat(40), tag: "v2026.12.20" };
const logDirectories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  for (const directory of logDirectories.splice(0)) rmSync(directory, { force: true, recursive: true });
});

function syntheticLauncher() {
  mocks.elapsed = 0;
  mocks.sleep.mockImplementation(async ms => { mocks.elapsed += ms; });
  const status: { exitCode: number | null } = { exitCode: null };
  const child = Object.assign(new EventEmitter(), status, {
    pid: 4321, connected: true, signalCode: null,
    unref: vi.fn(), kill: vi.fn(),
    send: vi.fn((_message: unknown, written: (error: Error | null) => void) => { written(null); }),
    disconnect: vi.fn(() => {
      child.connected = false;
      child.emit("disconnect");
    }),
  });
  mocks.spawn.mockImplementation(() => {
    queueMicrotask(() => child.emit("message", { type: "relay-release-generation", generation }));
    return child;
  });
  mocks.spawnSync.mockReturnValue({ status: 0, stdout: "4322", stderr: "" });
  mocks.execFileSync.mockImplementation((program: string, args: string[]) => {
    if (program === "lsof") return `n${checkout}`;
    return args.at(-1) === "pgid=" ? String(child.pid) : `node ${backendBundle(checkout).entry(generation)}`;
  });
  const signal = vi.spyOn(process, "kill").mockImplementation(() => true);
  const launch = releaseLaunch(message => logDirectories.push(dirname(message.split("Startup log ")[1])));
  return { child, launch, signal };
}

it("keeps release IPC referenced through readiness and releases it after the matching smoke receipt", async () => {
  const { child, launch } = syntheticLauncher();
  await launch.waitForReady(checkout, target);
  expect(child.disconnect).not.toHaveBeenCalled();
  expect(child.unref).not.toHaveBeenCalled();
  mocks.sleep.mockReturnValue(Promise.withResolvers<void>().promise);
  const complete = launch.completeSmoke(checkout);
  expect(child.send).toHaveBeenCalledWith({ type: "relay-release-smoke-complete", generation }, expect.any(Function));
  expect(child.unref).not.toHaveBeenCalled();
  child.emit("message", { type: "relay-release-smoke-acknowledged", generation });
  await complete;
  expect(child.disconnect).toHaveBeenCalledOnce();
  expect(child.unref).toHaveBeenCalledOnce();
});

it("bounds a missing smoke receipt and keeps the launcher referenced", async () => {
  const { child, launch, signal } = syntheticLauncher();
  await launch.waitForReady(checkout, target);
  const started = mocks.elapsed;
  await expect(launch.completeSmoke(checkout)).rejects.toThrow("did not acknowledge completed release smoke");
  expect(mocks.elapsed - started).toBe(5000);
  expect(child.unref).not.toHaveBeenCalled();
  child.kill.mockImplementationOnce(() => {
    child.exitCode = 0;
    return true;
  });
  signal.mockImplementation(() => { throw Object.assign(new Error("Exited"), { code: "ESRCH" }); });
  await launch.stop();
  expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  expect(signal).toHaveBeenCalledExactlyOnceWith(-child.pid, 0);
});

it("reports unconfirmed shutdown at five seconds without killing or releasing a launcher still draining", async () => {
  const { child, launch, signal } = syntheticLauncher();
  await launch.waitForReady(checkout, target);
  const started = mocks.elapsed;
  await expect(launch.stop()).rejects.toThrow("allow active work to drain");
  expect(mocks.elapsed - started).toBe(5000);
  expect(child.disconnect).toHaveBeenCalledOnce();
  expect(child.unref).not.toHaveBeenCalled();
  expect(child.kill).not.toHaveBeenCalled();
  expect(signal).not.toHaveBeenCalled();
});

it("preserves a failed graceful stop after the owned group exits", async () => {
  const { child, launch, signal } = syntheticLauncher();
  await launch.waitForReady(checkout, target);
  child.disconnect.mockImplementationOnce(() => { child.exitCode = 1; });
  signal.mockImplementation(() => { throw Object.assign(new Error("Exited"), { code: "ESRCH" }); });
  await expect(launch.stop()).rejects.toThrow("without proving a clean dashboard stop");
  expect(signal).toHaveBeenCalledExactlyOnceWith(-child.pid, 0);
});

it.each(["before backend", "disconnect", "wrong generation", "receipt write failure", "completed"] as const)(
  "handles controller loss with launch state %s", async state => {
    const channel = Object.assign(new EventEmitter(), {
      connected: true,
      stderr: { write: vi.fn(() => true) },
      send: vi.fn((_message: unknown, written: (error: Error | null) => void) => {
        written(null);
        return true;
      }),
    });
    const drain = vi.fn();
    channel.on("SIGTERM", drain);
    const controller = watchReleaseController(channel);
    await controller.publish(generation);
    if (state !== "before backend") await controller.prepare();
    expect(channel.send).toHaveBeenCalledExactlyOnceWith({ type: "relay-release-generation", generation }, expect.any(Function));
    expect(drain).not.toHaveBeenCalled();
    if (state === "receipt write failure") {
      channel.send.mockImplementationOnce((_message, written) => {
        written(new Error("Synthetic channel failure"));
        return false;
      });
    }
    if (state !== "disconnect" && state !== "before backend") {
      channel.emit("message", { type: "relay-release-smoke-complete", generation: state === "wrong generation" ? "d".repeat(64) : generation });
    }
    await Promise.resolve();
    channel.connected = false;
    channel.emit("disconnect");
    if (state === "before backend") await expect(controller.prepare()).rejects.toThrow("before dashboard startup");
    controller.close();
    if (state === "completed") {
      expect(channel.send).toHaveBeenLastCalledWith({ type: "relay-release-smoke-acknowledged", generation }, expect.any(Function));
      expect(drain).not.toHaveBeenCalled();
      expect(channel.stderr.write).not.toHaveBeenCalled();
    } else {
      expect(drain).toHaveBeenCalledOnce();
      expect(channel.stderr.write).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Preserve this log."));
    }
  },
);
