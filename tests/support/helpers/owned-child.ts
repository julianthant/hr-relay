import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

interface StartOptions {
  command: string;
  args: readonly string[];
  readyMs: number;
  stopMs: number;
  signal?: AbortSignal;
  ready(child: ChildProcessWithoutNullStreams, signal: AbortSignal): Promise<void>;
  release?: (signal: AbortSignal) => Promise<void> | void;
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 2147483647) throw new Error(`Invalid child group ${pid}`);
  try {
    return process.kill(-pid, signal);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}

function discoverGroups(groups: Set<number>, deadline: number) {
  const table = execFileSync("/bin/ps", ["-A", "-o", "pid=,ppid=,pgid="], {
    encoding: "utf8",
    timeout: Math.max(1, Math.ceil(deadline - performance.now())),
    killSignal: "SIGKILL",
  });
  const rows = table.trim().split("\n").map(row => row.trim().split(/\s+/u).map(Number));
  const owned = new Set<number>();
  let previous = -1;
  while (previous !== owned.size) {
    previous = owned.size;
    for (const [pid, parent, group] of rows) {
      if (!groups.has(group) && !owned.has(parent)) continue;
      owned.add(pid);
      if (pid === group) groups.add(group);
    }
  }
}

async function waitForGroups(groups: number[], deadline: number) {
  while (groups.some(group => signalGroup(group, 0))) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    await delay(Math.min(10, Math.ceil(remaining)));
  }
  return true;
}

const killGraceMs = 2000;
const cancellationMarginMs = 50;

function registeredGroups(directory: string): number[] {
  const groups: number[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && /^owned-child-[a-zA-Z0-9]{6}$/u.test(entry.name)) {
      groups.push(...registeredGroups(join(directory, entry.name)));
    }
    if (entry.isFile() && /^\.owned-group-[1-9]\d*$/u.test(entry.name)) {
      groups.push(Number(entry.name.slice(".owned-group-".length)));
    }
  }
  return groups;
}

function signalNewGroups(groups: Set<number>, directory: string, signal: NodeJS.Signals) {
  for (const group of registeredGroups(directory)) {
    if (groups.has(group)) continue;
    groups.add(group);
    signalGroup(group, signal);
  }
}

async function drainGroups(groups: Set<number>, directory: string, deadline: number, signal: NodeJS.Signals) {
  do {
    const stopped = await waitForGroups([...groups], deadline);
    const size = groups.size;
    signalNewGroups(groups, directory, signal);
    if (size === groups.size) return stopped;
  } while (performance.now() < deadline);
  return false;
}

async function terminate(pid: number, directory: string, killDeadline: number, cleanup: unknown[]) {
  const deadline = killDeadline - killGraceMs;
  const groups = new Set([pid]);
  try {
    discoverGroups(groups, deadline);
  } catch (error) {
    cleanup.push(error);
  }
  for (const group of registeredGroups(directory)) groups.add(group);
  for (const group of groups) signalGroup(group, "SIGTERM");
  if (await drainGroups(groups, directory, deadline, "SIGTERM")) return;
  try {
    discoverGroups(groups, killDeadline);
  } catch (error) {
    cleanup.push(error);
  }
  const descendants = [...groups].slice(1).reverse();
  for (const group of descendants) signalGroup(group, "SIGKILL");
  await waitForGroups(descendants, Math.min(performance.now() + 100, killDeadline));
  signalGroup(pid, "SIGKILL");
  if (!await drainGroups(groups, directory, killDeadline, "SIGKILL")) {
    throw new Error(`Child process tree ${pid} survived SIGKILL`);
  }
}

async function releaseFolder({ release, stopMs }: StartOptions, deadline: number) {
  if (!release) return;
  const controller = new AbortController();
  const remaining = Math.max(0, Math.min(stopMs, Math.floor(deadline - performance.now() - cancellationMarginMs)));
  const timeout = Promise.withResolvers<never>();
  function cancel() {
    const error = Object.assign(new Error(`Child folder release timed out after ${remaining} ms`), {
      name: "ChildReleaseTimeoutError",
    });
    timeout.reject(error);
    controller.abort(error);
  }
  const timer = setTimeout(cancel, remaining);
  if (!remaining) cancel();
  try {
    await Promise.race([timeout.promise, Promise.resolve().then(() => release(controller.signal))]);
  } finally {
    clearTimeout(timer);
  }
}

async function finish(errors: unknown[], options: StartOptions, deadline: number) {
  try {
    await releaseFolder(options, deadline);
  } catch (error) {
    errors.push(error);
  }
  if (!errors.length) return;
  const [primary, ...cleanup] = errors;
  if (!cleanup.length) throw primary;
  if (primary instanceof Error && Reflect.defineProperty(primary, "cause", {
    configurable: true,
    value: new AggregateError(cleanup, "Child cleanup failed", { cause: primary.cause }),
  })) throw primary;
  throw new AggregateError(errors, "Child failed", { cause: primary });
}

function exitError(child: ChildProcessWithoutNullStreams) {
  const { exitCode, signalCode } = child;
  return Object.assign(new Error(`Child ${child.pid} exited with ${signalCode ?? exitCode}`), {
    name: "ChildExitError", exitCode, signalCode,
  });
}

async function waitForReady(child: ChildProcessWithoutNullStreams, options: StartOptions) {
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const timeout = setTimeout(() => controller.abort(Object.assign(
    new Error(`Child readiness timed out after ${options.readyMs} ms`), { name: "ChildReadinessTimeoutError" },
  )), options.readyMs);
  const failed = Promise.withResolvers<never>();
  const onAbort = () => failed.reject(signal.reason);
  const onExit = () => failed.reject(exitError(child));
  signal.addEventListener("abort", onAbort);
  child.once("exit", onExit);
  child.once("error", failed.reject);
  try {
    signal.throwIfAborted();
    await Promise.race([failed.promise, once(child, "spawn", { signal })]);
    await Promise.race([failed.promise, options.ready(child, signal)]);
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", onAbort);
    child.off("exit", onExit);
    child.off("error", failed.reject);
    controller.abort();
  }
}

function removeDirectory(directory: string, errors: unknown[]) {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch (error) {
    errors.push(error);
  }
}

function launch(options: StartOptions) {
  const directory = mkdtempSync(join(tmpdir(), "owned-child-"));
  try {
    const child = spawn(options.command, options.args, {
      detached: true,
      env: { ...process.env, TMPDIR: directory },
    });
    return { child, directory };
  } catch (error) {
    const errors = [error];
    removeDirectory(directory, errors);
    if (errors.length > 1) throw new AggregateError(errors, "Child launch failed", { cause: error });
    throw error;
  }
}

export async function startOwnedChild(options: StartOptions) {
  const errors: unknown[] = [];
  let launched: ReturnType<typeof launch>;
  try {
    options.signal?.throwIfAborted();
    launched = launch(options);
  } catch (error) {
    await finish([error], options, performance.now() + options.stopMs + killGraceMs);
    throw error;
  }
  const { child, directory } = launched;
  child.on("error", error => errors.push(error));
  let stopping: Promise<void> | undefined;
  async function shutdown() {
    const deadline = performance.now() + options.stopMs + killGraceMs;
    const running = child.exitCode === null && child.signalCode === null;
    const cleanup: unknown[] = [];
    try {
      if (child.pid !== undefined) await terminate(child.pid, directory, deadline, cleanup);
    } catch (error) {
      cleanup.push(error);
    }
    const expectedSignal = running && (child.signalCode === "SIGTERM" || child.signalCode === "SIGKILL");
    if (!expectedSignal && (child.signalCode || child.exitCode)) {
      if (!errors.some(error => error instanceof Error && error.name === "ChildExitError")) {
        errors.push(exitError(child));
      }
    }
    removeDirectory(directory, cleanup);
    await finish([...errors, ...cleanup], options, deadline);
  }
  function stop() {
    return stopping ??= shutdown();
  }
  try {
    if (child.pid !== undefined) writeFileSync(join(directory, `.owned-group-${child.pid}`), "");
    await waitForReady(child, options);
    return { child, stop };
  } catch (error) {
    if (!errors.includes(error)) errors.unshift(error);
    await stop();
    throw error;
  }
}
