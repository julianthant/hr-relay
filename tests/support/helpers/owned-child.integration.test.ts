import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { startOwnedChild } from "./owned-child.js";

const probePath = fileURLToPath(new URL("../processes/owned-child-probe.ts", import.meta.url));
const launch = { command: process.execPath, prefixArgs: [probePath] };

function probe(mode: string, release?: (signal: AbortSignal, assertActive: () => void) => Promise<void> | void) {
  return startOwnedChild({
    command: launch.command,
    args: [...launch.prefixArgs, mode],
    readyMs: 5000,
    stopMs: 200,
    async ready(child, signal) {
      const data: unknown = (await once(child.stdout, "data", { signal }))[0];
      expect(String(data)).toBe("ready");
    },
    release,
  });
}

it("aborts readiness and reaps the whole group before releasing a timed-out start", async () => {
  let group = 0;
  let aborted = false;
  const release = vi.fn();
  await expect(startOwnedChild({
    command: "sh",
    args: ["-c", 'trap "wait; exit 0" TERM; "$1" "$2" silent & echo $!; wait', "probe", process.execPath, probePath],
    readyMs: 1000,
    stopMs: 500,
    async ready(child, signal) {
      group = Number(child.pid);
      signal.addEventListener("abort", () => { aborted = true; });
      await once(child.stdout, "data", { signal });
      await once(child.stdout, "data", { signal });
    },
    release,
  })).rejects.toMatchObject({ name: "ChildReadinessTimeoutError" });
  expect(aborted).toBe(true);
  expect(group).toBeGreaterThan(0);
  expect(() => process.kill(-group, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  expect(release).toHaveBeenCalledOnce();
});

it("escalates an ignored graceful stop once within the fixed kill grace", async () => {
  let descendant = 0;
  const release = vi.fn(async () => {
    expect(descendant).toBeGreaterThan(0);
    expect(() => process.kill(descendant, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  });
  const owned = await startOwnedChild({
    command: "sh",
    args: ["-c", 'trap "printf ignored; wait; read hold" TERM; "$1" "$2" silent & printf "ready %s" "$!"; wait', "probe", process.execPath, probePath],
    readyMs: 5000,
    stopMs: 200,
    async ready(child, signal) {
      const message: unknown = (await once(child.stdout, "data", { signal }))[0];
      expect(String(message)).toMatch(/^ready [1-9]\d*$/u);
      descendant = Number(String(message).split(" ")[1]);
      expect(process.kill(descendant, 0)).toBe(true);
    },
    release,
  });
  const ignored = once(owned.child.stdout, "data");
  const start = performance.now();
  await Promise.all([owned.stop(), owned.stop()]);
  expect(performance.now() - start).toBeLessThan(200 + 2000);
  expect(performance.now() - start).toBeGreaterThanOrEqual(199);
  expect(String((await ignored)[0])).toBe("ignored");
  expect(owned.child.signalCode).toBe("SIGKILL");
  expect(release).toHaveBeenCalledOnce();
});

it("keeps a failed exit primary and attaches folder release failure", async () => {
  const failure = new Error("folder release failed");
  const owned = await probe("fail", async () => { throw failure; });
  await expect(owned.stop()).rejects.toMatchObject({
    name: "ChildExitError",
    exitCode: 23,
  });
  await expect(owned.stop()).rejects.toHaveProperty("cause", expect.any(AggregateError));
  await expect(owned.stop()).rejects.toMatchObject({ cause: { errors: [failure] } });
});

it("preserves the original readiness failure through cleanup", async () => {
  const failure = new Error("invalid handshake");
  await expect(startOwnedChild({
    command: process.execPath,
    args: [probePath, "silent"],
    readyMs: 5000,
    stopMs: 200,
    ready: async () => { throw failure; },
    release: async () => { throw new Error("cleanup"); },
  })).rejects.toBe(failure);
  expect(failure.cause).toBeInstanceOf(AggregateError);
});

it("keeps a frozen readiness error as the cause when release also fails", async () => {
  const failure = new Error("invalid handshake");
  Object.freeze(failure);
  const cleanup = new Error("release failed");
  const start = startOwnedChild({
    command: process.execPath,
    args: [probePath, "silent"],
    readyMs: 5000,
    stopMs: 200,
    ready: async () => { throw failure; },
    release: async () => { throw cleanup; },
  });
  await expect(start).rejects.toBeInstanceOf(AggregateError);
  await expect(start).rejects.toHaveProperty("cause", failure);
  await expect(start).rejects.toHaveProperty("errors", [failure, cleanup]);
});

it.each(["start", "stop"])("cancels stalled release after a failed %s without losing the failure", async phase => {
  const pending = Promise.withResolvers<void>();
  const removed = vi.fn();
  const failure = new Error("readiness failed");
  let cancelled = false;
  const release = async (signal: AbortSignal) => {
    signal.addEventListener("abort", () => { cancelled = true; });
    await pending.promise;
    signal.throwIfAborted();
    removed();
  };
  const result = phase === "start" ? startOwnedChild({
    command: process.execPath,
    args: [probePath, "silent"],
    readyMs: 5000,
    stopMs: 200,
    ready: async () => { throw failure; },
    release,
  }) : (await probe("fail", release)).stop();
  await expect(result).rejects.toMatchObject({
    cause: { errors: [{ name: "ChildReleaseTimeoutError" }] },
  });
  if (phase === "start") await expect(result).rejects.toBe(failure);
  else await expect(result).rejects.toMatchObject({ name: "ChildExitError", exitCode: 23 });
  expect(cancelled).toBe(true);
  pending.resolve();
  await pending.promise;
  expect(removed).not.toHaveBeenCalled();
});

it("charges delayed release to the same stop budget as escalation", async () => {
  const owned = await startOwnedChild({
    command: process.execPath,
    args: [probePath, "stall"],
    readyMs: 5000,
    stopMs: 2500,
    async ready(child, signal) {
      await once(child.stdout, "data", { signal });
    },
    release: signal => delay(2300, undefined, { signal }),
  });
  const start = performance.now();
  await expect(owned.stop()).rejects.toMatchObject({ name: "ChildReleaseTimeoutError" });
  expect(owned.child.signalCode).toBe("SIGKILL");
  expect(performance.now() - start).toBeLessThan(4500);
});

it("checks for group exit and escalates even when TERM fails", async () => {
  const release = vi.fn();
  const owned = await probe("stall", release);
  const failure = new Error("TERM failed");
  const kill = process.kill.bind(process);
  const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid === -Number(owned.child.pid) && signal === "SIGTERM") throw failure;
    return kill(pid, signal);
  });
  try {
    await expect(owned.stop()).rejects.toBe(failure);
    expect(spy).toHaveBeenCalledWith(-Number(owned.child.pid), 0);
    expect(owned.child.signalCode).toBe("SIGKILL");
    expect(release).toHaveBeenCalledOnce();
  } finally {
    spy.mockRestore();
  }
});

it("retains the exit failure and withholds release without group exit proof", async () => {
  const release = vi.fn();
  const owned = await probe("fail", release);
  const kill = process.kill.bind(process);
  const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid === -Number(owned.child.pid) && signal === 0) throw new Error("cannot inspect group");
    return kill(pid, signal);
  });
  try {
    await expect(owned.stop()).rejects.toMatchObject({
      name: "ChildExitError",
      exitCode: 23,
      cause: { errors: [{ name: "ChildGroupUnconfirmedError" }] },
    });
    expect(release).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});

it("never starts a synchronous release after its budget expires", async () => {
  const release = vi.fn();
  const owned = await probe("fail", release);
  const closed = once(owned.child, "close");
  owned.child.kill("SIGTERM");
  await closed;
  const clock = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(3000);
  try {
    await expect(owned.stop()).rejects.toMatchObject({
      cause: { errors: [{ name: "ChildReleaseTimeoutError" }] },
    });
    expect(release).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

it("rejects group proof observed after the stop deadline without a release callback", async () => {
  const owned = await probe("clean");
  const closed = once(owned.child, "close");
  owned.child.kill("SIGTERM");
  await closed;
  expect(owned.child.exitCode).toBe(0);
  const clock = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(2201);
  try {
    await expect(owned.stop()).rejects.toMatchObject({ name: "ChildStopTimeoutError" });
  } finally {
    clock.mockRestore();
  }
});

it.each(["sync", "microtask"])("rejects a late %s release before the timer runs", async mode => {
  let offset = 0;
  const now = performance.now.bind(performance);
  const release = vi.fn(() => {
    if (mode === "microtask") return Promise.resolve().then(() => { offset = 3000; });
    offset = 3000;
  });
  const owned = await probe("fail", release);
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + offset);
  try {
    await expect(owned.stop()).rejects.toMatchObject({
      name: "ChildExitError",
      exitCode: 23,
      cause: { errors: [{ name: "ChildReleaseTimeoutError" }] },
    });
    expect(release).toHaveBeenCalledOnce();
  } finally {
    clock.mockRestore();
  }
});

it("refuses a mutation after a wait crosses the release deadline before timer delivery", async () => {
  let offset = 0;
  const now = performance.now.bind(performance);
  const remove = vi.fn();
  const owned = await probe("clean", async (signal, assertActive) => {
    await Promise.resolve();
    offset = 300;
    expect(signal.aborted).toBe(false);
    assertActive();
    remove();
  });
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + offset);
  try {
    await expect(owned.stop()).rejects.toMatchObject({ name: "ChildReleaseTimeoutError" });
    expect(remove).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

it.each(["spawn", "continuation"])("rejects late readiness at %s before timer delivery", async phase => {
  let offset = 0;
  const now = performance.now.bind(performance);
  const ready = vi.fn(async () => {
    await Promise.resolve();
    offset = 6000;
  });
  const release = vi.fn();
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + offset);
  try {
    const start = startOwnedChild({
      command: process.execPath,
      args: [probePath, "silent"],
      readyMs: 5000,
      stopMs: 200,
      ready,
      release,
    });
    if (phase === "spawn") offset = 6000;
    await expect(start.then(owned => owned.stop())).rejects.toMatchObject({ name: "ChildReadinessTimeoutError" });
    expect(ready).toHaveBeenCalledTimes(phase === "spawn" ? 0 : 1);
    expect(release).toHaveBeenCalledOnce();
  } finally {
    clock.mockRestore();
  }
});

it.each(["getter", "attachment"])("retains both failures when cause %s throws", async mode => {
  const inaccessible = () => { throw new Error("inaccessible cause"); };
  const original = new Error("readiness failed");
  const failure = mode === "getter"
    ? Object.defineProperty(original, "cause", { get: inaccessible })
    : new Proxy(original, { defineProperty: inaccessible });
  const cleanup = new Error("release failed");
  const result = await startOwnedChild({
    command: process.execPath,
    args: [probePath, "silent"],
    readyMs: 5000,
    stopMs: 200,
    ready: async () => { throw failure; },
    release: () => { throw cleanup; },
  }).catch((error: unknown) => error);
  expect(result).toBeInstanceOf(AggregateError);
  if (!(result instanceof AggregateError)) throw new Error("Missing aggregate");
  expect(result.cause).toBe(failure);
  expect(result.errors[0]).toBe(failure);
  expect(result.errors[1]).toBe(cleanup);
});
