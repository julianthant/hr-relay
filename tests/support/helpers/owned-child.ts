import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

interface StartOptions {
  command: string;
  args: readonly string[];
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

async function terminate(pid: number, deadline: number, cleanup: unknown[]) {
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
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

async function beforeDeadline(
  deadline: number,
  expired: Error,
  controller: AbortController,
  run: (assertActive: () => void) => Promise<void> | void,
) {
  const wake = Promise.withResolvers<void>();
  let timer: NodeJS.Timeout | undefined;
  function schedule() {
    const remaining = deadline - performance.now();
    if (remaining <= 0) wake.resolve();
    else timer = setTimeout(schedule, Math.ceil(remaining));
  }
  function assertActive() {
    if (performance.now() >= deadline) controller.abort(expired);
    controller.signal.throwIfAborted();
  }
  try {
    schedule();
    assertActive();
    await Promise.race([wake.promise, run(assertActive)]);
  } catch (error) {
    assertActive();
    throw error;
  } finally {
    clearTimeout(timer);
  }
  assertActive();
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

async function finish(errors: unknown[], options: StartOptions, deadline: number, confirmed = true) {
  try {
    if (confirmed) await releaseFolder(options, deadline);
  } catch (error) {
    errors.push(error);
  }
  if (!errors.length) return;
  const [primary] = errors;
  if (errors.length === 1) throw primary;
  throw new AggregateError(errors, "Child failed", { cause: primary });
}

function exitError(child: ChildProcessWithoutNullStreams) {
  const { exitCode, signalCode } = child;
  return Object.assign(new Error(`Child ${child.pid} exited with ${signalCode ?? exitCode}`), {
    name: "ChildExitError", exitCode, signalCode,
  });
}

async function waitForReady(
  child: ChildProcessWithoutNullStreams,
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

export async function startOwnedChild(options: StartOptions) {
  const errors: unknown[] = [];
  const readyDeadline = performance.now() + options.readyMs;
  let child: ChildProcessWithoutNullStreams;
  try {
    options.signal?.throwIfAborted();
    child = spawn(options.command, options.args, { detached: true });
  } catch (error) {
    await finish([error], options, performance.now() + options.stopMs + killGraceMs);
    throw error;
  }
  child.on("error", error => errors.push(error));
  let exit: Error | undefined;
  function childFailure() {
    return exit ??= exitError(child);
  }
  let stopping: Promise<void> | undefined;
  async function shutdown() {
    const deadline = performance.now() + options.stopMs + killGraceMs;
    const running = child.exitCode === null && child.signalCode === null;
    const cleanup: unknown[] = [];
    const confirmed = child.pid === undefined || await terminate(child.pid, deadline, cleanup);
    const expectedSignal = running && (child.signalCode === "SIGTERM" || child.signalCode === "SIGKILL");
    if (!expectedSignal && (child.signalCode || child.exitCode)) {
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
    return { child, stop };
  } catch (error) {
    if (!errors.includes(error)) errors.unshift(error);
    await stop();
    throw error;
  }
}
