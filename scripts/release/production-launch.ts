import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, mkdtempSync, openSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { rebuildRuntimeIsolation } from "../../src/backend/app/config/runtime-isolation.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { backendBundle, GENERATION } from "../dev/relay-start.js";
import type { PublishedReleaseTarget } from "./github.js";
import { openProductionSession } from "./production-session.js";

const { backendPort } = rebuildRuntimeIsolation;
const pollMs = 1000;
const startupTimeoutMs = 60_000;
const shutdownTimeoutMs = 5_000;

function dashboardGroupExists(pid: number): boolean {
  try { return process.kill(-pid, 0); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}

async function waitForDashboardGroupExit(child: ChildProcess, pid: number): Promise<void> {
  const deadline = systemClock.monotonicMs() + shutdownTimeoutMs;
  while (childRunning(child) || dashboardGroupExists(pid)) {
    const remaining = deadline - systemClock.monotonicMs();
    if (remaining <= 0) throw new Error("Dashboard shutdown could not be confirmed within five seconds. Preserve the startup log and allow active work to drain.");
    await sleep(Math.min(pollMs, remaining));
  }
  if (child.exitCode !== 0 || child.signalCode !== null) {
    throw new Error("The release launcher exited without proving a clean dashboard stop. Preserve the startup log.");
  }
}

function listenerGeneration(pid: string, checkout: string): string | undefined {
  const command = execFileSync("ps", ["-ww", "-p", pid, "-o", "command="], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const generation = command.split("/").at(-2);
  return generation !== undefined && GENERATION.test(generation) && command.endsWith(` ${backendBundle(checkout).entry(generation)}`)
    ? generation : undefined;
}

export function productionListener(checkout: string | undefined) {
  const result = spawnSync("lsof", ["-nP", "-tiTCP:" + backendPort, "-sTCP:LISTEN"], { encoding: "utf8" });
  if (result.error !== undefined) throw result.error;
  if (result.status === 1 && result.stdout === "" && result.stderr === "") return undefined;
  const pids = new Set(result.stdout.trim().split("\n"));
  const pid = [...pids][0];
  if (result.status !== 0 || result.stderr !== "" || pids.size !== 1 || !/^\d+$/u.test(pid)) {
    throw new Error("Could not prove exclusive dashboard listener ownership.");
  }
  const cwd = execFileSync("lsof", ["-a", "-p", pid, "-d", "cwd", "-Fn"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim().split("\n").at(-1);
  const generation = checkout !== undefined && cwd === `n${checkout}` ? listenerGeneration(pid, checkout) : undefined;
  if (generation === undefined) {
    throw new Error("The dashboard listener is not the production dashboard in the production checkout.");
  }
  return { pid, generation };
}

interface Launch {
  child?: ChildProcess;
  generation?: string;
  readyPid?: string;
  error?: Error;
  completion?: ReturnType<typeof Promise.withResolvers<void>>;
  session?: Awaited<ReturnType<typeof openProductionSession>>;
  shutdown?: Promise<{ stopped: true } | { stopped: false; error: unknown }>;
  signal: AbortSignal;
}

function childRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

async function stopChild({ child, completion }: Launch): Promise<void> {
  const pid = child?.pid;
  if (child === undefined || pid === undefined) return;
  if (child.connected) child.disconnect();
  if (completion !== undefined && childRunning(child)) child.kill("SIGTERM");
  await waitForDashboardGroupExit(child, pid);
}

function beginShutdown(launch: Launch) {
  return launch.shutdown ??= stopChild(launch).then(
    () => ({ stopped: true as const }),
    (error: unknown) => ({ stopped: false as const, error }),
  );
}

async function stop(launch: Launch): Promise<void> {
  const result = await beginShutdown(launch);
  if (!result.stopped) throw result.error;
}

function launchFailure(launch: Launch, error: Error): void {
  launch.error ??= error;
  launch.completion?.reject(launch.error);
}

function receiveProof(launch: Launch, message: unknown): void {
  if (typeof message === "object" && message !== null && Object.keys(message).length === 2
    && "type" in message && "generation" in message && typeof message.generation === "string") {
    if (message.type === "relay-release-generation" && launch.generation === undefined && GENERATION.test(message.generation)) {
      launch.generation = message.generation;
      return;
    }
    if (message.type === "relay-release-smoke-acknowledged" && launch.completion !== undefined
      && message.generation === launch.generation) {
      launch.completion.resolve();
      return;
    }
  }
  launchFailure(launch, new Error("Invalid release launcher IPC proof."));
}

function spawnLauncher(launch: Launch, checkout: string, { commit, tag, tree }: PublishedReleaseTarget, report: (message: string) => void) {
  launch.signal.throwIfAborted();
  const log = join(mkdtempSync(join(tmpdir(), "relay-release-")), "dashboard.log");
  report(`Starting the production dashboard. Startup log ${log}`);
  launch.signal.throwIfAborted();
  const fd = openSync(log, "wx", 0o600);
  try {
    const child = spawn(process.execPath, [join(checkout, "scripts", "dev", "relay-start.ts"), "serve-release", commit, tag, tree],
      { cwd: checkout, detached: true, stdio: ["ignore", fd, fd, "ipc"] });
    launch.child = child;
    child.on("error", error => launchFailure(launch, error));
    child.on("message", (message: unknown) => receiveProof(launch, message));
    child.once("disconnect", () => launchFailure(launch, new Error("The release launch channel closed.")));
  } finally { closeSync(fd); }
}

function spawnedListener(launch: Launch, checkout: string): string | undefined {
  launch.signal.throwIfAborted();
  if (launch.error !== undefined) throw launch.error;
  const { child, generation } = launch;
  if (child?.pid === undefined || !childRunning(child)) throw new Error("The production dashboard exited during startup.");
  if (!child.connected || launch.shutdown !== undefined) throw new Error("The release launch is no longer under verification.");
  if (generation === undefined) return undefined;
  const listener = productionListener(checkout);
  if (listener === undefined) return undefined;
  const group = execFileSync("ps", ["-p", listener.pid, "-o", "pgid="], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  if (group !== String(child.pid) || listener.generation !== generation) {
    throw new Error("The production dashboard listener differs from the owned launch generation.");
  }
  return listener.pid;
}

async function completeSmoke(launch: Launch, checkout: string): Promise<void> {
  const { child, readyPid, generation } = launch;
  if (child === undefined || readyPid === undefined || generation === undefined || launch.completion !== undefined) {
    throw new Error("Missing or already acknowledged release smoke custody.");
  }
  assertListener(launch, checkout, readyPid);
  const completion = Promise.withResolvers<void>();
  launch.completion = completion;
  const timer = new AbortController();
  try {
    const timeout = sleep(shutdownTimeoutMs, undefined, { signal: timer.signal }).then(() => {
      throw new Error("The launcher did not acknowledge completed release smoke within five seconds.");
    });
    const send = new Promise<void>((resolve, reject) => {
      child.send({ type: "relay-release-smoke-complete", generation }, error => {
        if (error) reject(error);
        else resolve();
      });
    });
    await Promise.race([Promise.all([send, completion.promise]), timeout]);
    assertListener(launch, checkout, readyPid);
    child.disconnect();
    child.unref();
  } finally {
    timer.abort();
  }
}

function assertListener(launch: Launch, checkout: string, pid: string): void {
  if (spawnedListener(launch, checkout) !== pid) throw new Error("The production dashboard listener changed during the smoke.");
}

async function waitForReady(launch: Launch, checkout: string) {
  const deadline = systemClock.monotonicMs() + startupTimeoutMs;
  while (systemClock.monotonicMs() < deadline) {
    const pid = spawnedListener(launch, checkout);
    if (pid !== undefined) {
      launch.session = await openProductionSession(() => assertListener(launch, checkout, pid));
      if (systemClock.monotonicMs() >= deadline) break;
      launch.readyPid = pid;
      return { pid, proof: launch.session.proof };
    }
    await sleep(pollMs, undefined, { signal: launch.signal });
  }
  throw new Error("Production dashboard startup could not be confirmed within 60 seconds.");
}

export function releaseLaunch(report: (message: string) => void) {
  const abort = new AbortController();
  const launch: Launch = { signal: abort.signal };
  const interrupt = (signal: NodeJS.Signals) => {
    abort.abort(new Error(`Production dashboard smoke interrupted by ${signal}.`));
    void beginShutdown(launch);
  };
  return {
    signal: abort.signal,
    watchInterrupts: () => {
      process.on("SIGINT", interrupt);
      process.on("SIGTERM", interrupt);
    },
    unwatchInterrupts: () => {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
    },
    stop: () => stop(launch),
    session: () => launch.session,
    assertListener: (checkout: string, pid: string) => assertListener(launch, checkout, pid),
    completeSmoke: (checkout: string) => completeSmoke(launch, checkout),
    waitForReady: (checkout: string, target: PublishedReleaseTarget) => {
      spawnLauncher(launch, checkout, target, report);
      return waitForReady(launch, checkout);
    },
  };
}
