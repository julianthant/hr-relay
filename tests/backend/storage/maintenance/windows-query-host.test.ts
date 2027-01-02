import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withWindowsQueryHost } from "../../../../src/backend/storage/maintenance/windows-query-host.js";
import { custodyFailureStage } from "../../../../src/backend/storage/maintenance/windows-root-custody.js";

const worker = Object.assign(new EventEmitter(), {
  postMessage: vi.fn(),
  terminate: vi.fn(async () => 1),
});

vi.mock("node:worker_threads", async importOriginal => ({
  ...await importOriginal<typeof import("node:worker_threads")>(),
  Worker: class {
    constructor() { return worker; }
  },
}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  worker.postMessage.mockImplementation(message => {
    if (message === "close") worker.emit("exit", 0);
  });
});

afterEach(() => {
  worker.removeAllListeners();
  vi.clearAllMocks();
  vi.useRealTimers();
});

it("keeps backup work outside reader startup until compilation succeeds", async () => {
  const work = vi.fn(async () => "done");
  const result = withWindowsQueryHost(work);
  await vi.advanceTimersByTimeAsync(9_999);
  expect(work).not.toHaveBeenCalled();
  expect(worker.postMessage).not.toHaveBeenCalled();
  worker.emit("message", "compiled");
  assert.equal(await result, "done");
  expect(work).toHaveBeenCalledOnce();
  expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith("close");
  assert.equal(vi.getTimerCount(), 0);
});

it.each(["55", "timeout", "spawn"])("refuses startup before backup work at %s", async stage => {
  const work = vi.fn(async () => undefined);
  const refusal = assert.rejects(withWindowsQueryHost(work), (error: unknown) =>
    error instanceof Error && error.message === "windows-root-unproved" && custodyFailureStage(error) === `process-query ${stage}`);
  if (stage === "timeout") await vi.advanceTimersByTimeAsync(10_000);
  else if (stage === "55") worker.emit("exit", 55);
  else worker.emit("message", "clear");
  await refusal;
  expect(work).not.toHaveBeenCalled();
});

it("terminates a stuck worker and refuses an unconfirmed close", async () => {
  worker.postMessage.mockImplementationOnce(() => undefined);
  const refusal = assert.rejects(withWindowsQueryHost(async () => undefined), { message: "windows-query-host-failed" });
  worker.emit("message", "compiled");
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(9_999);
  expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith("close");
  expect(worker.terminate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await refusal;
  expect(worker.terminate).toHaveBeenCalledOnce();
});
