import { execFile, spawn, spawnSync, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { beforeDeadline } from "./owned-child-deadline.js";

export type { SpawnOptions } from "node:child_process";
export type ChildProcessModule = typeof import("node:child_process");

export function mockedChildProcesses(vi: Pick<typeof import("vitest").vi, "isMockFunction" | "mocked">) {
  if (!vi.isMockFunction(spawn) || !vi.isMockFunction(spawnSync)) throw new Error("Expected mocked child process functions");
  return { spawn: vi.mocked(spawn), spawnSync: vi.mocked(spawnSync) };
}

export function captureNode(args: readonly string[], options: { env: NodeJS.ProcessEnv; timeoutMs: number; executable?: string; cwd?: string; signal?: AbortSignal }) {
  return promisify(execFile)(options.executable ?? process.execPath, args, {
    cwd: options.cwd, env: options.env, signal: options.signal, timeout: options.timeoutMs, maxBuffer: 64 * 1024 * 1024,
  });
}

export function spawnIpcNode(args: string[], options: { executable: string; cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; deadline: AbortSignal }, browser: boolean) {
  return spawn(options.executable, args, {
    cwd: options.cwd, env: options.env, timeout: options.timeoutMs, signal: options.deadline,
    stdio: browser ? ["ignore", "pipe", "pipe", "pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe", "ipc", "pipe"],
  });
}

interface StartOptions {
  command: string;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
  stdio?: "pipe" | "ipc";
  reportForcedStop?: boolean;
  skipTerm?: boolean;
  expectedExit?: number | NodeJS.Signals;
  readyMs: number;
  stopMs: number;
  signal?: AbortSignal;
  ready(child: ChildProcessWithoutNullStreams, signal: AbortSignal): Promise<void>;
  release?: (signal: AbortSignal, assertActive: () => void) => Promise<void> | void;
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid >= 2 ** 31) throw new Error(`Invalid child group ${pid}`);
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}

const killGraceMs = 2000;
const cancellationMarginMs = 50;

async function waitForGroup(pid: number, deadline: number) {
  let failure: unknown;
  for (;;) {
    try {
      if (!signalGroup(pid, 0)) return;
    } catch (error) {
      failure = error;
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      throw Object.assign(new Error(`Cannot confirm exit of child group ${pid}`, { cause: failure }), {
        name: "ChildGroupUnconfirmedError",
      });
    }
    await delay(Math.min(10, Math.ceil(remaining)));
  }
}

async function terminate(pid: number, deadline: number, cleanup: unknown[], force: boolean) {
  const signals = force ? ["SIGKILL"] as const : ["SIGTERM", "SIGKILL"] as const;
  for (const signal of signals) {
    try {
      signalGroup(pid, signal);
    } catch (error) {
      cleanup.push(error);
    }
    try {
      await waitForGroup(pid, signal === "SIGTERM" ? deadline - killGraceMs : deadline);
      if (performance.now() >= deadline) {
        cleanup.push(Object.assign(new Error(`Child group ${pid} exit confirmed too late`), {
          name: "ChildStopTimeoutError",
        }));
        return false;
      }
      return true;
    } catch (error) {
      if (signal === "SIGKILL") cleanup.unshift(error);
    }
  }
  return false;
}

async function releaseFolder({ release, stopMs }: StartOptions, deadline: number) {
  if (!release) return;
  const controller = new AbortController();
  const start = performance.now();
  const releaseDeadline = Math.min(start + stopMs, deadline - cancellationMarginMs);
  const remaining = Math.max(0, Math.floor(releaseDeadline - start));
  const error = Object.assign(new Error(`Child folder release timed out after ${remaining} ms`), {
    name: "ChildReleaseTimeoutError",
  });
  await beforeDeadline(releaseDeadline, error, controller, check => release(controller.signal, check));
}

const groupedFailures = new WeakMap<object, readonly unknown[]>();

export function ownedChildFailures(error: unknown): readonly unknown[] {
  if (typeof error === "object" && error !== null) return groupedFailures.get(error) ?? [error];
  return [error];
}

async function finish(errors: unknown[], options: StartOptions, deadline: number, confirmed = true) {
  try {
    if (confirmed) await releaseFolder(options, deadline);
  } catch (error) {
    errors.push(error);
  }
  if (!errors.length) return;
  const [primary] = errors;
  if (errors.length === 1) throw primary;
  const aggregate = new AggregateError(errors, "Child failed", { cause: primary });
  groupedFailures.set(aggregate, errors);
  throw aggregate;
}

function exitError(child: ChildProcess, ipc: boolean) {
  const { exitCode, signalCode } = child;
  const status = signalCode ?? (ipc ? `code ${exitCode}` : exitCode);
  return Object.assign(new Error(`Child ${child.pid} exited with ${status}`), {
    name: "ChildExitError", exitCode, signalCode,
  });
}

async function waitForReady(
  child: ChildProcess,
  options: StartOptions,
  deadline: number,
  childFailure: () => Error,
) {
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const expired = Object.assign(new Error(`Child readiness timed out after ${options.readyMs} ms`), {
    name: "ChildReadinessTimeoutError",
  });
  const failed = Promise.withResolvers<never>();
  const onAbort = () => failed.reject(signal.reason);
  const onExit = () => failed.reject(childFailure());
  try {
    await beforeDeadline(deadline, expired, controller, async check => {
      signal.throwIfAborted();
      child.once("exit", onExit);
      child.once("error", failed.reject);
      signal.addEventListener("abort", onAbort);
      await Promise.race([failed.promise, once(child, "spawn", { signal })]);
      check();
      signal.throwIfAborted();
      if (!hasPipes(child)) throw new Error("Owned child requires piped standard streams");
      await Promise.race([failed.promise, options.ready(child, signal)]);
      check();
      signal.throwIfAborted();
    });
  } finally {
    signal.removeEventListener("abort", onAbort);
    child.off("exit", onExit);
    child.off("error", failed.reject);
    controller.abort();
  }
}

function hasPipes(child: ChildProcess): child is ChildProcessWithoutNullStreams {
  return child.stdin !== null && child.stdout !== null && child.stderr !== null;
}

function launch(options: StartOptions) {
  return spawn(options.command, options.args, {
    detached: true,
    env: options.env,
    stdio: options.stdio === "ipc" ? ["pipe", "pipe", "pipe", "ipc"] : "pipe",
  });
}

async function requestStop(child: ChildProcess, deadline: number, cleanup: unknown[], skipTerm = false) {
  try {
    if (child.connected) child.send("stop");
  } catch (error) {
    cleanup.push(error);
    if (!skipTerm) return;
  }
  while (child.exitCode === null && child.signalCode === null) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return;
    await delay(Math.min(10, Math.ceil(remaining)));
  }
}

function observeClose(child: ChildProcess, mode: "group" | "kill" | "direct") {
  let closed = false;
  const closure = new Promise<void>(resolve => {
    child.once("close", () => {
      closed = true;
      resolve();
    });
  });
  return async (deadline: number, cleanup: unknown[]) => {
    if (mode !== "direct" && child.pid !== undefined && process.platform !== "win32") {
      if (!await terminate(child.pid, deadline, cleanup, mode === "kill")) return false;
    } else if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch (error) { cleanup.push(error); }
    }
    if (closed && process.platform !== "win32") return true;
    const expired = Object.assign(new Error(`Child ${child.pid} close unconfirmed`), { name: "ChildCloseTimeoutError" });
    try {
      await beforeDeadline(deadline, expired, new AbortController(), () => closure);
      return true;
    } catch (error) {
      cleanup.push(error);
      return false;
    }
  };
}

export function ownWorkerChild(child: ChildProcess) {
  const stopAndConfirm = observeClose(child, "direct");
  return async () => {
    const errors: unknown[] = [];
    await stopAndConfirm(performance.now() + killGraceMs, errors);
    if (errors.length) throw new AggregateError(errors, "Worker closure failed");
  };
}

function reportExit(child: ChildProcess, running: boolean, options: StartOptions) {
  const status = child.signalCode ?? child.exitCode;
  if (!status || status === options.expectedExit) return false;
  return !running || options.reportForcedStop || (status !== "SIGTERM" && status !== "SIGKILL");
}

export async function startOwnedChild(options: StartOptions) {
  const errors: unknown[] = [];
  const readyDeadline = performance.now() + options.readyMs;
  let child: ChildProcess;
  try {
    options.signal?.throwIfAborted();
    child = launch(options);
  } catch (error) {
    await finish([error], options, performance.now() + options.stopMs + killGraceMs);
    throw error;
  }
  const stopAndConfirm = observeClose(child, options.skipTerm ? "kill" : "group");
  child.on("error", error => errors.push(error));
  let exit: Error | undefined;
  function childFailure() {
    return exit ??= exitError(child, options.stdio === "ipc");
  }
  let stopping: Promise<void> | undefined;
  async function shutdown() {
    const deadline = performance.now() + options.stopMs + killGraceMs;
    const running = child.exitCode === null && child.signalCode === null;
    const cleanup: unknown[] = [];
    if (running && options.stdio === "ipc" && (child.connected || options.skipTerm)) {
      const termMs = options.skipTerm || process.platform === "win32" ? 0 : Math.min(100, options.stopMs / 2);
      await requestStop(child, deadline - killGraceMs - termMs, cleanup, options.skipTerm);
    }
    const confirmed = await stopAndConfirm(deadline, cleanup);
    if (reportExit(child, running, options)) {
      const failure = childFailure();
      if (!errors.includes(failure)) errors.push(failure);
    }
    await finish([...errors, ...cleanup], options, deadline, confirmed);
  }
  function stop() {
    return stopping ??= shutdown();
  }
  try {
    await waitForReady(child, options, readyDeadline, childFailure);
    if (!hasPipes(child)) throw new Error("Owned child requires piped standard streams");
    return { child, stop };
  } catch (error) {
    if (!errors.includes(error)) errors.unshift(error);
    await stop();
    throw error;
  }
}
