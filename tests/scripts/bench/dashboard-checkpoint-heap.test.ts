import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { Session } from "node:inspector";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createHeapProbe, heapProfileFile, heapThreadSlug, readHeapBreakdown, type HeapBreakdown,
} from "../../../scripts/bench/dashboard-checkpoint-heap.js";
import { heapSites } from "../../../scripts/bench/dashboard-checkpoint-heap-report.js";
import {
  duplicateOrdinalHeapProfile, orphanAndDuplicateHeapProfile, orphanSampleHeapProfile, orphanSharingOrdinalHeapProfile,
  orphansSharingOrdinalHeapProfile, sampledHeapProfile,
} from "../../support/fixtures/bench/sampled-heap-profile.js";

const MiB = 1024 * 1024;
const memory = (rss: number) => ({ rss, heapUsed: MiB, heapTotal: 2 * MiB, external: 0, arrayBuffers: 0 });
function byteProbe(options: Parameters<typeof createHeapProbe>[0]) {
  const probe = createHeapProbe(options);
  return { ...probe, ready: (rss: number) => probe.ready(memory(rss)), rss: (rss: number) => probe.rss(memory(rss)) };
}
const created: string[] = [];
const workers: Worker[] = [];
afterEach(async () => {
  await Promise.all(workers.splice(0).map(worker => worker.terminate()));
  for (const path of created.splice(0)) rmSync(path, { recursive: true, force: true });
});
const breakdown = (rssBytes: number): HeapBreakdown => (
  { rssBytes, heapUsedBytes: MiB, heapTotalBytes: 2 * MiB, externalBytes: 0, arrayBuffersBytes: 0, workers: [] });

it.each([
  ["heap-ready-main.heapprofile", { moment: "ready", thread: "main" }],
  ["heap-peak-worker-3-relay-dashboard-read-queue.heapprofile", { moment: "peak", thread: "worker-3-relay-dashboard-read-queue" }],
  ["heap-quit-main.heapprofile", { moment: "quit", thread: "main" }],
  ["heap-later-main.heapprofile", undefined],
  ["backend.cpuprofile", undefined],
  ["heap-ready-../main.heapprofile", undefined],
])("reads the moment and thread from the file name %s", (name, expected) => {
  expect(heapProfileFile(name)).toEqual(expected);
});

it("names a worker's profile file after its inspector title", () => {
  expect(heapThreadSlug("[worker 3] relay-dashboard-read-queue")).toBe("worker-3-relay-dashboard-read-queue");
});

it("reads every running worker's heap and leaves out one that has exited", async () => {
  const stats = { used_heap_size: 3 * MiB, total_heap_size: 5 * MiB, external_memory: MiB };
  const result = await readHeapBreakdown([
    { threadId: 4, threadName: "relay-dashboard-read-queue", getHeapStatistics: () => Promise.resolve(stats) },
    { threadId: 5, threadName: null, getHeapStatistics: () => Promise.resolve(stats) },
    { threadId: 6, threadName: "gone", getHeapStatistics: () => Promise.reject(Object.assign(new Error("Worker stopped"), { code: "ERR_WORKER_NOT_RUNNING" })) },
  ]);
  expect(result.rssBytes).toBeGreaterThan(result.heapUsedBytes);
  expect(result.workers).toEqual([
    { name: "relay-dashboard-read-queue", heapUsedBytes: 3 * MiB, heapTotalBytes: 5 * MiB, externalBytes: MiB },
    { name: "thread-5", heapUsedBytes: 3 * MiB, heapTotalBytes: 5 * MiB, externalBytes: MiB },
  ]);
});

it.each(["statistics unavailable", "ERR_WORKER_NOT_RUNNING"])("refuses a live worker heap failure with message %s", async message => {
  const failure = new Error(message);
  const worker = { threadId: 7, threadName: "live", getHeapStatistics: () => Promise.reject(failure) };
  const read = vi.fn(() => readHeapBreakdown([worker])).mockResolvedValueOnce(breakdown(100 * MiB));
  const probe = byteProbe({ directory: "unused", profiled: false, read });
  await probe.ready(100 * MiB);
  await expect(probe.rss(120 * MiB)).rejects.toThrow("checkpoint-heap-worker-read-failed");
  expect(() => probe.result()).toThrow("checkpoint-heap-worker-read-failed");
});

it("refuses an unfinished worker heap read at checkpoint publication", async () => {
  const probe = byteProbe({ directory: "unused", profiled: false, read: () => Promise.resolve(breakdown(MiB)) });
  const pending = probe.ready(MiB);
  expect(() => probe.result()).toThrow("checkpoint-heap-read-pending");
  await pending;
  expect(probe.result().heapReady).toEqual(breakdown(MiB));
});

it("keeps the breakdown at ready and the one at the highest RSS, reading again only after 16 MiB of growth", async () => {
  const readings = [breakdown(100 * MiB), breakdown(140 * MiB), breakdown(120 * MiB)];
  const read = vi.fn(() => Promise.resolve(readings.shift() ?? breakdown(0)));
  const probe = byteProbe({ directory: "unused", profiled: false, read });
  expect(probe.result()).toEqual({ heapReady: undefined, heapPeak: undefined });
  await probe.ready(100 * MiB);
  expect(probe.rss(110 * MiB)).toBeUndefined();
  await probe.rss(140 * MiB);
  expect(probe.rss(150 * MiB)).toBeUndefined();
  await probe.rss(156 * MiB);
  probe.quit();
  expect(read).toHaveBeenCalledTimes(3);
  expect(probe.result()).toEqual({ heapReady: breakdown(100 * MiB), heapPeak: breakdown(140 * MiB) });
});

it.each(["ready", "peak"])("refuses an unanswered %s allocation capture after worker detach", async moment => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "relay-checkpoint-heap-"));
  created.push(directory);
  const post = (method: string, params: Record<string, unknown> | ((error: null, result: { profile: object }) => void)) => {
    if (method === "HeapProfiler.getSamplingProfile" && typeof params === "function") params(null, { profile: {} });
  };
  const connect = vi.spyOn(Session.prototype, "connect").mockImplementationOnce(function (this: Session) {
    Object.defineProperty(this, "post", { value: post });
  });
  const worker = { threadId: 7, threadName: "live", getHeapStatistics: vi.fn(() => Promise.resolve({
    used_heap_size: MiB, total_heap_size: 2 * MiB, external_memory: 0,
  })) };
  const probe = byteProbe({ directory, profiled: true, read: (context, observation) => readHeapBreakdown([worker], undefined, context, observation) });
  const session = connect.mock.contexts[0];
  connect.mockRestore();
  if (!(session instanceof Session)) throw new Error("missing inspector session");
  const workerInfo = { workerId: "7", type: "worker", title: "live", url: "" };
  const attach = (sessionId: string) => session.emit("NodeWorker.attachedToWorker", {
    method: "NodeWorker.attachedToWorker", params: { sessionId, workerInfo, waitingForDebugger: true },
  });
  const detach = (sessionId: string) => session.emit("NodeWorker.detachedFromWorker", {
    method: "NodeWorker.detachedFromWorker", params: { sessionId },
  });
  attach("gone");
  detach("gone");
  if (moment === "ready") attach("live");
  await probe.ready(MiB);
  if (moment === "peak") {
    expect(probe.result().heapReady?.workers).toHaveLength(1);
    attach("live");
    await probe.rss(65 * MiB);
  }
  detach("live");
  probe.quit();
  expect(worker.getHeapStatistics).toHaveBeenCalledTimes(moment === "ready" ? 1 : 2);
  expect(readdirSync(directory)).toContain(`heap-${moment}-main.heapprofile`);
  expect(() => probe.result()).toThrow("checkpoint-heap-worker-profile-pending");
});

it("writes a live heap profile for the main thread and for a worker started after sampling began", async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "relay-checkpoint-heap-"));
  created.push(directory);
  const probe = byteProbe({ directory, profiled: true, read: () => Promise.resolve(breakdown(MiB)) });
  const worker = new Worker(`
    const { parentPort } = require("node:worker_threads");
    globalThis.kept = Array.from({ length: 200000 }, (_, index) => ({ index, text: "kept-" + index }));
    parentPort.postMessage("allocated");
    setInterval(() => {}, 1000);
  `, { eval: true, name: "relay-heap-test" });
  workers.push(worker);
  await new Promise(resolve => { worker.once("message", resolve); });
  await probe.ready(MiB);
  await vi.waitFor(() => { expect(readdirSync(directory)).toHaveLength(2); }, { timeout: 10_000 });
  const files = readdirSync(directory).sort();
  const [mainFile, workerFile] = files.map(heapProfileFile);
  expect(mainFile).toEqual({ moment: "ready", thread: "main" });
  expect(workerFile?.moment).toBe("ready");
  expect(workerFile?.thread).toMatch(/^worker-\d+-relay-heap-test$/u);
  const sampled = heapSites(JSON.parse(readFileSync(join(directory, files[1] ?? ""), "utf8")), "/checkout");
  expect(sampled.totalBytes).toBeGreaterThan(4 * MiB);
  probe.quit();
  expect(readdirSync(directory)).toContain("heap-quit-main.heapprofile");
});

it("records a new RSS peak between growth samples without moving the growth interval", async () => {
  const probe = createHeapProbe({ directory: "unused", profiled: false, read: context => Promise.resolve(breakdown(context.rssBytes)) });
  await probe.ready(memory(100 * MiB));
  await probe.peak(memory(110 * MiB));
  expect(probe.result().heapPeak).toEqual(breakdown(110 * MiB));
  expect(probe.rss(memory(116 * MiB))).toBeInstanceOf(Promise);
});

const WorkerMessageSchema = z.object({ sessionId: z.string(), message: z.string() });
const WorkerRequestSchema = z.object({ id: z.int(), method: z.string() });
function stackDepth(): number {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = Infinity;
  const { stack } = new Error("depth");
  Error.stackTraceLimit = limit;
  if (stack === undefined) throw new Error("missing stack");
  return stack.split("\n").length;
}
function answeringInspector(reply: (call: number) => unknown, detachAtMainRead?: number) {
  const calls = { main: 0, worker: 0 };
  const mainDepths: number[] = [], mainOrder: string[] = [];
  let inMainReply = false;
  let session: Session | undefined;
  const post = (method: string, params?: Record<string, unknown> | ((error: null, result: { profile: unknown }) => void)) => {
    if (method === "HeapProfiler.getSamplingProfile" && typeof params === "function") {
      if (inMainReply) throw new Error("nested Inspector request");
      inMainReply = true;
      calls.main += 1;
      mainDepths.push(stackDepth());
      mainOrder.push(`request ${String(calls.main)}`);
      if (calls.main === detachAtMainRead) queueMicrotask(() => {
        session?.emit("NodeWorker.detachedFromWorker", { method: "NodeWorker.detachedFromWorker", params: { sessionId: "live" } });
      });
      params(null, { profile: reply(calls.main) });
      inMainReply = false;
      mainOrder.push(`callback ${String(calls.main)} returned`);
    }
    if (method !== "NodeWorker.sendMessageToWorker") return;
    const { sessionId, message } = WorkerMessageSchema.parse(params);
    const request = WorkerRequestSchema.parse(JSON.parse(message));
    if (request.method !== "HeapProfiler.getSamplingProfile") return;
    calls.worker += 1;
    if (calls.main === detachAtMainRead) return;
    session?.emit("NodeWorker.receivedMessageFromWorker", { method: "NodeWorker.receivedMessageFromWorker",
      params: { sessionId, message: JSON.stringify({ id: request.id, result: { profile: reply(calls.worker) } }) } });
  };
  const connect = vi.spyOn(Session.prototype, "connect").mockImplementationOnce(function (this: Session) {
    Object.defineProperty(this, "post", { value: post });
  });
  const attach = () => {
    const [context] = connect.mock.contexts;
    connect.mockRestore();
    if (!(context instanceof Session)) throw new Error("missing inspector session");
    session = context;
    session.emit("NodeWorker.attachedToWorker", { method: "NodeWorker.attachedToWorker",
      params: { sessionId: "live", workerInfo: { workerId: "7", type: "worker", title: "live", url: "" }, waitingForDebugger: true } });
  };
  return { calls, mainDepths, mainOrder, attach };
}

it.each([["ready", 1], ["peak", 2]] as const)("captures an attached worker that exits during the %s main heap read", async (moment, call) => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "relay-checkpoint-heap-"));
  created.push(directory);
  const inspector = answeringInspector(() => sampledHeapProfile, call);
  const probe = byteProbe({ directory, profiled: true, read: context => Promise.resolve(breakdown(context.rssBytes)) });
  inspector.attach();
  await probe.ready(MiB);
  await probe.rss(65 * MiB);
  probe.quit();
  expect(probe.result().heapPeak).toEqual(breakdown(65 * MiB));
  expect(inspector.calls).toEqual({ main: 3, worker: call });
  const file = join(directory, `heap-${moment}-worker-7-live.heapprofile`);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(sampledHeapProfile);
});

it("asks V8 again when an allocation profile names a sample outside its node tree, so the peak heap figures are recorded", async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "relay-checkpoint-heap-"));
  created.push(directory);
  const inspector = answeringInspector(call => call % 2 === 1 ? orphanSampleHeapProfile : sampledHeapProfile);
  const withWorker = (rssBytes: number): HeapBreakdown => ({ ...breakdown(rssBytes),
    workers: [{ name: "live", heapUsedBytes: MiB, heapTotalBytes: 3 * MiB, externalBytes: 0 }] });
  const probe = byteProbe({ directory, profiled: true, read: context => Promise.resolve(withWorker(context.rssBytes)) });
  inspector.attach();
  await probe.ready(MiB);
  await probe.rss(65 * MiB);
  expect(inspector.calls).toEqual({ main: 4, worker: 4 });
  expect(probe.result()).toEqual({ heapReady: withWorker(MiB), heapPeak: withWorker(65 * MiB) });
  const files = readdirSync(directory).sort();
  expect(files).toEqual(["heap-peak-main.heapprofile", "heap-peak-worker-7-live.heapprofile", "heap-ready-main.heapprofile", "heap-ready-worker-7-live.heapprofile"]);
  for (const file of files) expect(heapSites(JSON.parse(readFileSync(join(directory, file), "utf8")), "/checkout").totalBytes).toBe(2 * MiB);
});

it("finishes the Inspector response before asking for a fresh quit profile", () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "relay-checkpoint-heap-"));
  created.push(directory);
  const inspector = answeringInspector(call => call < 3 ? orphanSampleHeapProfile : sampledHeapProfile);
  const probe = byteProbe({ directory, profiled: true, read: () => Promise.resolve(breakdown(MiB)) });
  inspector.attach();
  probe.quit();
  expect(inspector.calls).toEqual({ main: 3, worker: 0 });
  expect(JSON.parse(readFileSync(join(directory, "heap-quit-main.heapprofile"), "utf8"))).toEqual(sampledHeapProfile);
});

it("sends all three main heap requests at one stack depth, each after the previous callback returns", () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "relay-checkpoint-heap-"));
  created.push(directory);
  const inspector = answeringInspector(() => orphanSampleHeapProfile);
  const probe = byteProbe({ directory, profiled: true, read: () => Promise.resolve(breakdown(MiB)) });
  inspector.attach();
  probe.quit();
  expect(inspector.mainOrder).toEqual([
    "request 1", "callback 1 returned", "request 2", "callback 2 returned", "request 3", "callback 3 returned",
  ]);
  const [first] = inspector.mainDepths;
  expect(inspector.mainDepths).toEqual([first, first, first]);
});

it("keeps the third inconsistent allocation profile, so the checkpoint report still refuses it", async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "relay-checkpoint-heap-"));
  created.push(directory);
  const inspector = answeringInspector(() => orphanSampleHeapProfile);
  const probe = byteProbe({ directory, profiled: true, read: () => Promise.resolve(breakdown(MiB)) });
  inspector.attach();
  await probe.ready(MiB);
  expect(inspector.calls).toEqual({ main: 3, worker: 3 });
  for (const file of readdirSync(directory)) {
    expect(() => heapSites(JSON.parse(readFileSync(join(directory, file), "utf8")), "/checkout")).toThrow("invalid heap sample 621");
  }
});

it.each([
  ["an empty profile", {}],
  ["no profile", null],
  ["a duplicate sample ordinal", duplicateOrdinalHeapProfile],
  ["a missing node beside a duplicate sample ordinal", orphanAndDuplicateHeapProfile],
  ["a missing-node sample sharing a kept sample's ordinal", orphanSharingOrdinalHeapProfile],
  ["two missing-node samples sharing an ordinal", orphansSharingOrdinalHeapProfile],
])("keeps %s from V8 without asking again", async (_name, profile) => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "relay-checkpoint-heap-"));
  created.push(directory);
  const inspector = answeringInspector(() => profile);
  const probe = byteProbe({ directory, profiled: true, read: () => Promise.resolve(breakdown(MiB)) });
  inspector.attach();
  await probe.ready(MiB);
  expect(inspector.calls).toEqual({ main: 1, worker: 1 });
  const files = readdirSync(directory);
  expect(files).toHaveLength(profile === null ? 0 : 2);
  for (const file of files) expect(() => heapSites(JSON.parse(readFileSync(join(directory, file), "utf8")), "/checkout")).toThrow();
});
