import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { testProcessImport } from "../compiled-process.js";
import { startOwnedChild } from "./owned-child.js";

const probePath = fileURLToPath(new URL("../processes/owned-child-probe.ts", import.meta.url));
const launch = { command: process.execPath, prefixArgs: [probePath] };

function probe(mode: string, release?: (signal: AbortSignal) => Promise<void>) {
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
    command: process.execPath,
    args: ["--import", testProcessImport(), probePath, "ignore"],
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

it.each(["exit", "during-stop"])("reaps a detached child after parent %s before release", async mode => {
  let descendant = 0;
  const release = vi.fn(() => {
    expect(descendant).toBeGreaterThan(0);
    expect(() => process.kill(descendant, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  });
  const owned = await startOwnedChild({
    command: process.execPath,
    args: ["--import", testProcessImport(), probePath, mode],
    readyMs: 5000,
    stopMs: 1000,
    async ready(child, signal) {
      child.stderr.on("data", (data: Buffer) => { descendant = Number(data.toString()); });
      await once(child.stdout, "data", { signal });
    },
    release,
  });
  if (mode === "exit") {
    const exited = once(owned.child, "close");
    owned.child.stdin.end("exit");
    await exited;
    expect(descendant).toBeGreaterThan(1);
    expect(process.kill(descendant, 0)).toBe(true);
  }
  await owned.stop();
  expect(release).toHaveBeenCalledOnce();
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
