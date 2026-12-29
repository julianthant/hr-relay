import { ZodError } from "zod";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, realpathSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createLedger } from "../../../scripts/bench/dashboard-checkpoint-captures.js";
import { runtimeProfiles } from "../../../src/models/config/define-runtime-isolation.js";
import { walkLaunch, type LaunchInput } from "../../../scripts/bench/dashboard-checkpoint-launch.js";
import { CHECKPOINT_FINISHER_FILE } from "../../../scripts/bench/dashboard-checkpoint-serve.js";
import { pendingShutdownFixture } from "../../support/fixtures/release/stopped-control.js";

const builds = vi.hoisted(() => [] as { pins?: readonly number[]; lockPort?: number }[]);
const failedWalk = vi.hoisted(() => vi.fn<(input: { probeSocket: string }) => Promise<never>>());
const pending = vi.hoisted(() => vi.fn<(workspace: string) => boolean>(() => false));

vi.mock("../../../scripts/bench/clone-browser.js", () => ({ withBenchBrowser: failedWalk }));
vi.mock("../../../src/backend/storage/maintenance/shutdown-markers.js", async original => ({
  ...await original<typeof import("../../../src/backend/storage/maintenance/shutdown-markers.js")>(), shutdownBackupPendingBeforeLock: pending,
}));

vi.mock("../../../scripts/build/backend.js", () => ({
  buildRelay: (options: { pins?: readonly number[]; lockPort?: number }) => { builds.push(options); return Promise.resolve("generation"); },
  buildBackend: () => Promise.resolve("serve-generation"),
}));

const held: Server[] = [];
afterEach(async () => {
  builds.length = 0;
  pending.mockReset();
  await Promise.all(held.splice(0).map(server => new Promise(resolve => { server.close(resolve); })));
});

it.each(["settled", "pending"])("verifies real %s markers before cleaning a failed checkpoint launch", async state => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "checkpoint-marker-test-")));
  const fixture = await pendingShutdownFixture(workspace);
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
  const closed = once(child, "close");
  const probed = Promise.withResolvers<void>();
  const retainClone = vi.fn();
  const walkError = new Error("screen-walk-failed");
  let directory: string | undefined;
  pending.mockImplementation(target => {
    expect(target).toBe(workspace);
    const result = fixture.probe();
    probed.resolve();
    return result;
  });
  failedWalk.mockImplementationOnce(({ probeSocket }) => {
    directory = probeSocket;
    writeFileSync(join(probeSocket, "finisher.pid"), String(child.pid));
    writeFileSync(join(probeSocket, CHECKPOINT_FINISHER_FILE), JSON.stringify({ pid: child.pid, endEpochMs: 1, code: 0 }));
    return Promise.reject(walkError);
  });
  const failed = walkLaunch({ ...launchInput, workspace, signal: AbortSignal.timeout(5_000), retainClone }).catch((error: unknown) => error);
  try {
    await probed.promise;
    fixture.assertPending();
    expect(existsSync(directory ?? "")).toBe(true);
    expect(retainClone).not.toHaveBeenCalled();
    if (state === "settled") await fixture.settle();
    child.stdin.end();
    await closed;
    const error: unknown = await failed;
    if (state === "settled") {
      expect(error).toBe(walkError);
      expect(retainClone).not.toHaveBeenCalled();
      expect(existsSync(directory ?? "")).toBe(false);
    } else {
      expect(error).toMatchObject({ errors: [walkError, expect.objectContaining({ message: "checkpoint-finisher-backup-pending" })] });
      expect(retainClone).toHaveBeenCalledOnce();
      expect(existsSync(directory ?? "")).toBe(true);
      fixture.assertPending();
    }
  } finally {
    child.stdin.end();
    await closed;
    await failed;
    await fixture.lifetime.close();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  }
});

async function occupy(port: number): Promise<void> {
  const server = createServer();
  await new Promise<void>(resolve => {
    server.once("error", () => { resolve(); });
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => { held.push(server); resolve(); });
  });
}

it.each([
  ["the pid it is given", 4242, [4242]],
  ["its own pid by default", undefined, [process.pid]],
])("pins the built serve bundle to %s", async (_title, pin, expected) => {
  const { checkpointServe } = await import("../../../scripts/bench/dashboard-checkpoint-launch.js");
  await (pin === undefined ? checkpointServe("bundle") : checkpointServe("bundle", pin));
  expect(builds.map(build => build.pins)).toEqual([expected]);
});

it.each([Number.NaN, 0, -1, 1.5])("rejects invalid process pin %s before starting a build", async pin => {
  const { checkpointServe } = await import("../../../scripts/bench/dashboard-checkpoint-launch.js");
  await expect(checkpointServe("bundle", pin)).rejects.toThrow(ZodError);
  expect(builds).toEqual([]);
});

it("builds a seeded bundle under a private lock while an installed Relay holds its launcher port", async () => {
  const installed = Object.values(runtimeProfiles).map(profile => profile.launcherLockPort);
  for (const port of installed) await occupy(port);
  const { checkpointServe } = await import("../../../scripts/bench/dashboard-checkpoint-launch.js");
  await checkpointServe("bundle");
  const [build] = builds;
  expect(build?.lockPort).toBeTypeOf("number");
  expect(installed).not.toContain(build?.lockPort);
});

it.each(["development", "staging"] as const)("builds a %s copy bundle under a private launcher lock", async profile => {
  const { checkpointServe } = await import("../../../scripts/bench/dashboard-checkpoint-launch.js");
  await checkpointServe("bundle");
  expect(builds).toHaveLength(1);
  expect(builds[0].lockPort).toBeGreaterThan(0);
  expect(builds[0].lockPort).not.toBe(runtimeProfiles[profile].launcherLockPort);
});

it.each([undefined, 4242])("uses the source entry without building for pin %s", async pin => {
  const { checkpointServe } = await import("../../../scripts/bench/dashboard-checkpoint-launch.js");
  expect(await checkpointServe("tsx", pin)).toEqual({ entry: "dashboard-checkpoint-serve.ts", execArgv: ["--import", "tsx"] });
  expect(builds).toEqual([]);
});

const launchInput = {
  captures: createLedger(),
  kind: "timed", serve: { entry: "serve", execArgv: [] }, workspace: "/tmp/seeded-store", profileId: "seeded",
  targets: { data: "seeded", logs: { runId: "run", day: "2026-12-10" }, review: { runId: "review", day: "2026-12-10" } },
  seeded: true as const, warmReads: 1, output: "/tmp", lockPort: 41234,
} satisfies Omit<LaunchInput, "signal" | "retainClone">;

it("removes the probe and reports the walk error promptly when no finisher started", async () => {
  let directory: string | undefined;
  const walkError = new Error("screen-walk-failed");
  const retainClone = vi.fn();
  failedWalk.mockImplementationOnce(({ probeSocket }) => {
    directory = probeSocket;
    return Promise.reject(walkError);
  });
  try {
    await expect(walkLaunch({ ...launchInput, signal: AbortSignal.timeout(5_000), retainClone })).rejects.toBe(walkError);
    expect(directory).toBeDefined();
    expect(existsSync(directory ?? "")).toBe(false);
    expect(retainClone).not.toHaveBeenCalled();
  } finally { if (directory !== undefined) rmSync(directory, { recursive: true, force: true }); }
});

it("waits for an outstanding finisher before removing a failed launch's probe", async () => {
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
  const closed = once(child, "close");
  const probe = Promise.withResolvers<string>();
  const retainClone = vi.fn();
  failedWalk.mockImplementationOnce(({ probeSocket }) => {
    writeFileSync(join(probeSocket, "finisher.pid"), String(child.pid));
    writeFileSync(join(probeSocket, CHECKPOINT_FINISHER_FILE), JSON.stringify({ pid: child.pid, endEpochMs: 1, code: 0 }));
    probe.resolve(probeSocket);
    return Promise.reject(new Error("screen-walk-failed"));
  });
  const failed = walkLaunch({ ...launchInput, signal: AbortSignal.timeout(5_000), retainClone }).catch((error: unknown) => error);
  const directory = await probe.promise;
  try {
    expect(await Promise.race([failed, delay(200, "waiting")])).toBe("waiting");
    expect(existsSync(directory)).toBe(true);
  } finally {
    child.stdin.end();
    await closed;
    await failed;
    const left = existsSync(directory);
    rmSync(directory, { recursive: true, force: true });
    expect(left).toBe(false);
  }
  expect(await failed).toEqual(new Error("screen-walk-failed"));
  expect(retainClone).not.toHaveBeenCalled();
});

it("retains the seed and probe when abort interrupts closure verification after a screen failure", async () => {
  const stop = new AbortController();
  const probe = Promise.withResolvers<string>();
  const retainClone = vi.fn();
  failedWalk.mockImplementationOnce(({ probeSocket }) => {
    stop.abort(new Error("checkpoint-interrupted"));
    probe.resolve(probeSocket);
    return Promise.reject(new Error("screen-walk-failed"));
  });
  await expect(walkLaunch({ ...launchInput, signal: stop.signal, retainClone })).rejects.toThrow("screen-walk-failed");
  const directory = await probe.promise;
  try {
    expect(retainClone).toHaveBeenCalledOnce();
    expect(readdirSync(directory)).toEqual(["lock-port"]);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
