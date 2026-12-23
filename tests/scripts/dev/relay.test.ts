import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { it, vi } from "vitest";
import { startRelay } from "../../../scripts/dev/relay.js";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async original => ({ ...await original<object>(), spawn: mocks.spawn }));

it("gives a queued stop its full drain after readiness and refuses a timeout exit", async () => {
  const { LAUNCHER_STOP_MS } = await import("../../../src/backend/app/bootstrap/stop-limit.js");
  const root = mkdtempSync(join(tmpdir(), "relay-queued-"));
  const directory = join(root, "launcher");
  const signals = new EventEmitter();
  const errors: string[] = [];
  const launched = Promise.withResolvers<void>();
  const child = Object.assign(new EventEmitter(), {
    connected: true, exitCode: null, signalCode: null, kill: vi.fn(), send: vi.fn(), stderr: new PassThrough(),
  });
  mocks.spawn.mockImplementationOnce(() => {
    launched.resolve();
    return child;
  });
  const running = startRelay({
    directory, lockPort: 0, signals, backendArguments: ["fixture"],
    write: () => undefined, writeError: line => errors.push(line),
  });
  try {
    await launched.promise;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    signals.emit("SIGTERM");
    vi.advanceTimersByTime(LAUNCHER_STOP_MS - 1);
    child.stderr.end("private error\nThe last stop did not finish.\n");
    child.emit("message", { type: "hrauto-dashboard-ready" });
    assert.equal(child.send.mock.calls.length, 1);
    vi.advanceTimersByTime(LAUNCHER_STOP_MS - 1);
    assert.deepEqual(child.kill.mock.calls, []);
    child.emit("close", 124, null);
    assert.equal(await running, 1);
    assert.equal(errors[0], "The last stop did not finish.");
    assert.ok(errors.some(line => line.includes("code 124")));
    assert.ok(!errors.join("").includes("private error"));
    assert.deepEqual(readdirSync(directory), []);
  } finally {
    vi.useRealTimers();
    child.emit("close", 124, null);
    await Promise.allSettled([running]);
    rmSync(root, { recursive: true, force: true });
  }
});
