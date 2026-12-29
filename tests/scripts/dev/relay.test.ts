import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { it, vi } from "vitest";
import { startRelay } from "../../../scripts/dev/relay.js";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async original => ({ ...await original<object>(), spawn: mocks.spawn }));

it.each(["never ready", "ready"])("bounds a queued stop when the backend is %s", async readiness => {
  const { LAUNCHER_STOP_MS } = await import("../../../src/backend/app/bootstrap/stop-limit.js");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-queued-")));
  mkdirSync(join(root, ".tracker"), { mode: 0o700 });
  mkdirSync(join(root, ".tracker", "control"), { mode: 0o700 });
  mkdirSync(join(root, ".tracker", "data"), { mode: 0o700 });
  writeFileSync(join(root, ".tracker", "control", "installation.json"), "{}");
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
    if (readiness === "never ready") {
      vi.advanceTimersByTime(1);
      assert.equal(await running, 1);
      assert.deepEqual(child.kill.mock.calls, [["SIGKILL"]]);
      assert.deepEqual(readdirSync(join(root, ".tracker", "data")), []);
      assert.deepEqual(readdirSync(join(root, ".tracker", "control")), ["installation.json", "stop-incomplete"]);
      return;
    }
    child.stderr.write("private error\nThe last stop did not finish.\nRelay could not check the last stop.\n");
    child.emit("message", { type: "hrauto-dashboard-ready" });
    assert.equal(child.send.mock.calls.length, 1);
    vi.advanceTimersByTime(LAUNCHER_STOP_MS - 1);
    assert.deepEqual(child.kill.mock.calls, []);
    child.emit("exit", 124, null);
    assert.ok(child.stderr.destroyed);
    child.emit("close", 124, null);
    assert.equal(await running, 1);
    assert.deepEqual(errors.slice(0, 2), ["The last stop did not finish.", "Relay could not check the last stop."]);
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
