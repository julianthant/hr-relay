import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { it, vi } from "vitest";
import { onTerminalStop } from "../../../../src/backend/app/host/closed-terminal.js";

it("routes terminal closure through the ordinary stop handler and removes all listeners", () => {
  const signals = new EventEmitter();
  const stop = vi.fn();
  const dispose = onTerminalStop(stop, signals);
  signals.emit("SIGTERM");
  signals.emit("SIGHUP");
  assert.equal(stop.mock.calls.length, process.platform === "win32" ? 1 : 2);
  dispose();
  assert.deepEqual(signals.eventNames(), []);
});
