import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { MessagePort } from "node:worker_threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { profileProcessQuery, windowsCommandState } from "../../../../src/backend/storage/maintenance/process-closure.js";
import { watchQueryPhase } from "../../../support/helpers/windows-runtime-job.js";
import { withWindowsQueryHost } from "../../../../src/backend/storage/maintenance/windows-query-host.js";

const worker = Object.assign(new EventEmitter(), {
  start: vi.fn<(ready: Int32Array, env: NodeJS.ProcessEnv) => void>(),
  postMessage: vi.fn(),
  terminate: vi.fn(async () => 1),
});

vi.mock("node:worker_threads", async importOriginal => ({
  ...await importOriginal<typeof import("node:worker_threads")>(),
  Worker: class {
    constructor(_path: URL, options: { workerData: Int32Array; env: NodeJS.ProcessEnv }) {
      worker.start(options.workerData, options.env);
      return worker;
    }
  },
}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  worker.start.mockImplementation(ready => { Atomics.store(ready, 0, 1); });
  worker.postMessage.mockImplementation((message: string | { ready: Int32Array; port: MessagePort }) => {
    if (typeof message === "string") worker.emit("exit", message === "abort" ? 1 : 0);
    else {
      message.port.postMessage({ status: 0, stdout: "clear" });
      message.port.close();
      Atomics.store(message.ready, 0, 1);
    }
  });
});

afterEach(() => {
  worker.removeAllListeners();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it("starts one reader on demand with separate waits for compilation and each query", async () => {
  using wait = vi.spyOn(Atomics, "wait");
  using standalone = vi.spyOn(profileProcessQuery, "spawnSync").mockReturnValue({
    pid: 1, output: [], status: 45, signal: null, stdout: "", stderr: "",
  });
  await withWindowsQueryHost(async () => {
    expect(worker.start).not.toHaveBeenCalled();
    for (let index = 0; index < 2; index++) {
      await Promise.resolve();
      assert.deepEqual(windowsCommandState("root", "volume"), { protected: "clear" });
    }
  });
  expect(standalone).not.toHaveBeenCalled();
  assert.equal(windowsCommandState("root", "volume"), "mapped");
  expect(standalone).toHaveBeenCalledOnce();
  expect(worker.start).toHaveBeenCalledOnce();
  assert.deepEqual(wait.mock.calls.map(call => call[3]), [10_000, 10_000, 10_000]);
  expect(worker.postMessage).toHaveBeenCalledTimes(3);
  expect(worker.postMessage).toHaveBeenLastCalledWith("close");
  assert.equal(vi.getTimerCount(), 0);
});

it("gives the reader the Windows user folder without inherited Node options", async () => {
  vi.stubEnv("LOCALAPPDATA", "synthetic-local-app-data");
  vi.stubEnv("NODE_OPTIONS", "--no-warnings");
  await withWindowsQueryHost(async () => windowsCommandState("root", "volume"));
  const environment = worker.start.mock.calls[0]?.[1];
  assert.equal(environment?.LOCALAPPDATA, "synthetic-local-app-data");
  assert.equal(environment?.NODE_OPTIONS, undefined);
});

it.each(["55", "timeout", "spawn"])("refuses the first query at startup stage %s without sending it", async stage => {
  using wait = vi.spyOn(Atomics, "wait");
  if (stage === "timeout") wait.mockReturnValueOnce("timed-out");
  else worker.start.mockImplementationOnce(ready => { Atomics.store(ready, 0, stage === "55" ? 55 : -1); });
  await withWindowsQueryHost(async () => {
    const failures: string[] = [];
    assert.equal(windowsCommandState("root", "volume", failure => failures.push(failure)), "unproved");
    assert.deepEqual(failures, [stage]);
    assert.throws(() => windowsCommandState("root", "volume"), /windows-query-host-closed/u);
  });
  expect(worker.start).toHaveBeenCalledOnce();
  expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith("abort");
});

it.each(["worker-timeout", "compile-timeout", "query-timeout"])("identifies %s without accepting an incomplete query", async stage => {
  using reader = watchQueryPhase();
  using wait = vi.spyOn(Atomics, "wait");
  if (stage === "compile-timeout") worker.start.mockImplementationOnce(ready => { Atomics.store(ready, 1, 1); });
  if (stage === "query-timeout") wait.mockReturnValueOnce("not-equal");
  wait.mockReturnValueOnce("timed-out");
  const result = withWindowsQueryHost(async () => {
    assert.equal(windowsCommandState("root", "volume"), "unproved");
    assert.equal(reader.current(), stage);
  });
  if (stage === "query-timeout") await assert.rejects(result, { message: "windows-query-host-failed" });
  else await result;
});

it("keeps the failed startup result when the worker ignores abort", async () => {
  using wait = vi.spyOn(Atomics, "wait").mockReturnValueOnce("timed-out");
  worker.postMessage.mockImplementationOnce(() => undefined);
  const result = withWindowsQueryHost(async () => {
    const failures: string[] = [];
    assert.equal(windowsCommandState("root", "volume", failure => failures.push(failure)), "unproved");
    assert.deepEqual(failures, ["timeout"]);
    return "deferred";
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(wait).toHaveBeenCalledOnce();
  expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith("abort");
  await vi.advanceTimersByTimeAsync(9_999);
  expect(worker.terminate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  assert.equal(await result, "deferred");
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it("terminates a stuck worker and refuses an unconfirmed close", async () => {
  const refusal = assert.rejects(withWindowsQueryHost(async () => {
    assert.deepEqual(windowsCommandState("root", "volume"), { protected: "clear" });
    worker.postMessage.mockImplementationOnce(() => undefined);
  }), { message: "windows-query-host-failed" });
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(9_999);
  expect(worker.postMessage).toHaveBeenLastCalledWith("close");
  expect(worker.terminate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await refusal;
  expect(worker.terminate).toHaveBeenCalledOnce();
});
