import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type { CaptureContext, Ledger } from "../../../scripts/bench/dashboard-checkpoint-captures.js";
import { createHeapProbe, readHeapBreakdown, type HeapBreakdown } from "../../../scripts/bench/dashboard-checkpoint-heap.js";
import { runCheckpointCommand } from "../../../scripts/bench/dashboard-checkpoint-run.js";
import { CHECKPOINT_SCREENS } from "../../../scripts/bench/dashboard-checkpoint-screens.js";
import { CHECKPOINT_FINISHER_FILE, CHECKPOINT_FINISHER_PROFILE_FILE, CHECKPOINT_PROBE_FILE, launchLedger, startBackendProfile } from "../../../scripts/bench/dashboard-checkpoint-serve.js";
import type { withCheckpointStore } from "../../../scripts/bench/dashboard-checkpoint-store.js";
import { duplicateOrdinalHeapProfile, orphanAndDuplicateHeapProfile, orphanSampleHeapProfile } from "../../support/fixtures/bench/sampled-heap-profile.js";

const browser = vi.hoisted(() => vi.fn());
vi.mock("../../../scripts/bench/clone-browser.js", () => ({ withBenchBrowser: browser }));
vi.mock("../../../scripts/bench/dashboard-checkpoint-store.js", () => ({
  withCheckpointStore: (_mode: unknown, use: Parameters<typeof withCheckpointStore>[1]) => use({
    workspace: "unused", profileId: "copy", retainClone: vi.fn(),
    targets: () => Promise.resolve({ data: "copy" as const, logs: { runId: "run", day: "2026-01-01" }, review: { runId: "review", day: "2026-01-01" } }),
  }),
}));
vi.mock("../../../src/backend/storage/maintenance/shutdown-markers.js", () => ({ shutdownBackupPendingBeforeLock: () => false }));

const MiB = 1024 * 1024;
const memory = (rss: number, committed: number) => ({
  rss: rss * MiB, heapTotal: committed * MiB, heapUsed: MiB, external: 0, arrayBuffers: 0,
});
const frame = { functionName: "(root)", url: "", lineNumber: 0, columnNumber: 0 };
const cpu = { startTime: 1, endTime: 2, samples: [1], timeDeltas: [1], nodes: [{ id: 1, callFrame: frame }] };
const allocated = (size: number) => ({ head: { id: 1, callFrame: frame, selfSize: size, children: [] }, samples: [{ nodeId: 1, ordinal: 1, size }] });
const heap = allocated(1);
const outputs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const path of outputs.splice(0)) rmSync(path, { recursive: true, force: true });
});

function attach(session: Session, sessionId: string, workerId = sessionId) {
  const workerInfo = { workerId, type: "worker", title: "relay-dashboard-read-search", url: "" };
  session.emit("NodeWorker.attachedToWorker", { method: "NodeWorker.attachedToWorker", params: { sessionId, workerInfo, waitingForDebugger: true } });
}

const growthReplies = new Map<string, object>([["empty growth", {}], ["orphan peak", orphanSampleHeapProfile]]);

const quitReplies = new Map<string, object>([
  ["missing at quit", orphanSampleHeapProfile], ["duplicate at quit", duplicateOrdinalHeapProfile], ["mixed at quit", orphanAndDuplicateHeapProfile],
]);

const orphanReply = (...samples: { nodeId: number; ordinal: number }[]) => (
  { ...orphanSampleHeapProfile, samples: samples.map(sample => ({ ...sample, size: MiB })) });
const changingReplies = new Map([
  [2, orphanSampleHeapProfile],
  [3, orphanReply({ nodeId: 2, ordinal: 650 }, { nodeId: 9, ordinal: 700 }, { nodeId: 0, ordinal: 5 })],
  [4, orphanReply({ nodeId: 12, ordinal: 900 }, { nodeId: 2, ordinal: 950 })],
]);

function allocationReply(scenario: string, call: number) {
  if (scenario === "changing at quit") return changingReplies.get(call);
  if (call === 2 && growthReplies.has(scenario)) return growthReplies.get(scenario);
  return call > 1 ? quitReplies.get(scenario) : undefined;
}

function inspector(scenario: string) {
  const sessions: Session[] = [];
  let main = 0;
  const reverse = reverseGrowth();
  vi.spyOn(Session.prototype, "connect").mockImplementation(function (this: Session) {
    sessions.push(this);
    const post = (method: string, params: Record<string, unknown> | ((error: Error | null, result: object) => void)) => {
      if (typeof params === "function") {
        if (method === "Profiler.stop") return params(null, { profile: cpu });
        main += 1;
        if (scenario === "snapshot") vi.spyOn(process, "memoryUsage").mockReturnValue(memory(300, 90));
        const profileReply = allocationReply(scenario, main);
        if (profileReply !== undefined) return params(null, { profile: profileReply });
        if (scenario === "reverse" && (main === 2 || main === 3)) {
          const profile = allocated(main * MiB);
          return reverse("main", () => { params(null, { profile }); });
        }
        if (main === 2 && scenario.startsWith("unanswered")) return;
        params(main === 2 && scenario.startsWith("rejected") ? new Error("failed") : null, { profile: heap });
      } else if (method === "NodeWorker.sendMessageToWorker") {
        reply(this, params, scenario, reverse);
      }
    };
    Object.defineProperty(this, "post", { value: post });
  });
  return sessions;
}

function reverseGrowth() {
  const first = new Map<string, () => void>();
  return (thread: string, send: () => void) => {
    const earlier = first.get(thread);
    if (!earlier) first.set(thread, send);
    else {
      send();
      earlier();
      first.delete(thread);
    }
  };
}

function workerProfile(method: string, scenario: string, id: number, sessionId: string) {
  if (method === "Profiler.stop") return cpu;
  if (scenario === "orphan peak" && id === 4) return orphanSampleHeapProfile;
  const growth = scenario === "reverse" && id > 3;
  return allocated((growth ? id : sessionId === "first" ? 1 : 2) * MiB);
}

function reply(session: Session, params: Record<string, unknown>, scenario: string, reverse: ReturnType<typeof reverseGrowth>) {
  const sessionId = z.string().parse(params.sessionId);
  const { method, id } = z.object({ method: z.string(), id: z.int() }).parse(JSON.parse(z.string().parse(params.message)));
  if (method !== "Profiler.stop" && method !== "HeapProfiler.getSamplingProfile") return;
  if (method === "Profiler.stop" && sessionId === "2" && scenario === "lane") return;
  if (method === "HeapProfiler.getSamplingProfile" && scenario === "worker") return;
  const message = JSON.stringify({ id, result: { profile: workerProfile(method, scenario, id, sessionId) } });
  const emit = () => { session.emit("NodeWorker.receivedMessageFromWorker", { method: "NodeWorker.receivedMessageFromWorker", params: { sessionId, message } }); };
  if (scenario === "reverse" && method === "HeapProfiler.getSamplingProfile" && id > 3) reverse(sessionId, emit);
  else if (scenario === "orphan peak" && sessionId === "3") setTimeout(emit, 5);
  else emit();
}

function read(scenario: string, captures: Ledger, context: CaptureContext, observation: NodeJS.MemoryUsage) {
  const getHeapStatistics = () => {
    if (scenario === "statistics") return Promise.reject(new Error("live read failed"));
    if (scenario === "exited") return Promise.reject(Object.assign(new Error("gone"), { code: "ERR_WORKER_NOT_RUNNING" }));
    return Promise.resolve({ used_heap_size: 1, total_heap_size: scenario === "orphan peak" ? 3 * MiB : 2, external_memory: 0 });
  };
  return readHeapBreakdown([{ threadId: 1, threadName: "test", getHeapStatistics }], captures, context, observation);
}

function attachWorkers(sessions: Session[], scenario: string) {
  if (scenario !== "no lane") attach(sessions[0], "1");
  if (scenario === "lane") attach(sessions[0], "2");
  if (["worker", "reverse", "orphan peak"].includes(scenario)) attach(sessions[1], "3");
  if (scenario === "same title") {
    attach(sessions[1], "first", "7");
    attach(sessions[1], "second", "8");
  }
}

async function reorderedReads(directory: string, profiled: boolean, captures: Ledger, scenario: string) {
  const breakdown = (rss: number, worker: number): HeapBreakdown => ({
    rssBytes: rss * MiB, heapUsedBytes: MiB, heapTotalBytes: 10 * MiB, externalBytes: 0, arrayBuffersBytes: 0,
    workers: [{ name: "test", heapUsedBytes: MiB, heapTotalBytes: worker * MiB, externalBytes: 0 }],
  });
  const ready = Promise.withResolvers<HeapBreakdown>();
  const read = vi.fn(() => Promise.resolve(breakdown(120, 9))).mockReturnValueOnce(ready.promise);
  const probe = createHeapProbe({ directory, profiled, captures, read });
  const pending = probe.ready(memory(100, 10));
  await probe.rss(memory(120, 10));
  if (scenario === "between") expect(probe.rss(memory(128, 10))).toBeUndefined();
  ready.resolve(breakdown(100, 3));
  await pending;
  probe.quit((scenario === "quit peak" ? 132 : 100) * MiB);
}

async function grow(probe: ReturnType<typeof createHeapProbe>, scenario: string, captures: Ledger) {
  if (["reverse", "empty growth", "snapshot"].includes(scenario)) {
    await probe.rss(memory(164, 20));
    await probe.rss(memory(228, 30));
  }
  if (scenario.endsWith("peak")) await probe.rss(memory(164, 20));
  if (scenario === "orphan peak") await vi.waitFor(() => { expect(captures.entries.filter(entry => entry.kind === "worker profile" && entry.state === "pending")).toEqual([]); });
}

async function sample(directory: string, scenario: string, captures: Ledger) {
  const profiled = directory.includes("relay-checkpoint-profiled-");
  const sessions = profiled ? inspector(scenario) : [];
  const profile = profiled ? startBackendProfile(directory, captures) : undefined;
  if (["ready last", "between", "quit peak"].includes(scenario)) {
    await reorderedReads(directory, profiled, captures, scenario);
    profile?.stopLanes();
    profile?.write();
    return;
  }
  let reading = ["exited", "orphan peak"].includes(scenario) ? scenario : "ok";
  const probe = createHeapProbe({ directory, profiled, captures, read: (context, observation) => read(reading, captures, context, observation) });
  if (profiled) attachWorkers(sessions, scenario);
  await probe.ready(memory(100, 10));
  await grow(probe, scenario, captures);
  if (profiled && scenario === "statistics") {
    reading = "statistics";
    await expect(probe.rss(memory(120, 10))).rejects.toThrow("checkpoint-heap-worker-read-failed");
  }
  profile?.stopLanes();
  probe.quit(100 * MiB);
  profile?.write();
}

async function launch(directory: string, scenario: string) {
  const captures = launchLedger(directory);
  await sample(directory, scenario, captures);
  const peak = new Map([["between", 128], ["quit peak", 132], ["ready last", 120], ["reverse", 228], ["snapshot", 228], ["empty growth", 228], ["orphan peak", 164]]);
  const probe = { pid: 1, readyEpochMs: 100, quitEpochMs: 200, quitMs: 1,
    rssReadyBytes: 100 * MiB, rssPeakBytes: (peak.get(scenario) ?? 100) * MiB, rssQuitBytes: (scenario === "quit peak" ? 132 : 100) * MiB,
    stalls: [], profileStartEpochMs: 1 };
  const write = (file: string, data: unknown) => writeFileSync(join(directory, file), JSON.stringify(data));
  write(CHECKPOINT_PROBE_FILE, { captures: captures.entries, probe });
  write(CHECKPOINT_FINISHER_FILE, { pid: 2 ** 22 + 1, endEpochMs: 210, code: 0 });
  write("finisher.pid", 1);
  write(CHECKPOINT_FINISHER_PROFILE_FILE, scenario === "empty finisher" ? { ...cpu, samples: [], timeDeltas: [] } : cpu);
  const reads = CHECKPOINT_SCREENS.flatMap(screen => (screen === "Queue" ? ["first", "warm", "warm"] : ["first", "warm"]).map(read => ({ screen, read, startEpochMs: 101, endEpochMs: 105, ms: 4 })));
  return { reads, longTasks: [], dayStream: { requestEpochMs: 102, responseEpochMs: 103 } };
}

function profileBrowser(scenario: string) {
  const ended = Promise.withResolvers<void>();
  const closed = vi.fn();
  const cdp = { send: vi.fn((method: string) => {
    if (method !== "Profiler.stop") return Promise.resolve({});
    ended.resolve();
    return scenario.startsWith("unfinished") ? new Promise(() => undefined) : Promise.resolve({ profile: cpu });
  }) };
  const locator = { first: () => ({ waitFor: vi.fn() }), waitFor: vi.fn() };
  const page = {
    setDefaultTimeout: vi.fn(), on: vi.fn(), goto: vi.fn(), locator: () => locator, getByRole: () => ({ click: vi.fn() }),
    evaluate: (_callback: unknown, arg: unknown) => Promise.resolve(typeof arg === "string" ? [] : 1),
  };
  const context = { addInitScript: vi.fn(), newCDPSession: () => cdp };
  browser.mockImplementation(async ({ probeSocket, signal }: { probeSocket: string; signal: AbortSignal }, use: (session: object) => Promise<unknown>) => {
    const walk = await launch(probeSocket, scenario);
    if (!probeSocket.includes("relay-checkpoint-profiled-")) return walk;
    try { return await use({ page, context, signal, origin: "http://127.0.0.1" }); }
    finally { closed(); }
  });
  return { cdp, ended: ended.promise, closed };
}

function run(scenario: string) {
  const output = mkdtempSync(join(tmpdir(), "checkpoint-run-"));
  outputs.push(output);
  if (scenario === "stale output") writeFileSync(join(output, "lane-search-99.cpuprofile"), JSON.stringify(cpu));
  const profiler = profileBrowser(scenario);
  const stop = new AbortController();
  const result = runCheckpointCommand({ kind: "copy", profile: "development" }, {
    shape: "tsx", output, runs: 1, warmReads: 1, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]),
  });
  return { output, result, stop, ...profiler };
}

it("keeps the main counters sampled with ready and peak RSS before Inspector replies", async () => {
  const { output, result } = run("snapshot");
  await result;
  const report = readFileSync(join(output, "checkpoint.md"), "utf8");
  expect(report).toContain("Backend memory at ready, profiled launch: RSS 100.0 MiB**\n- main thread: heap 1.0 MiB used of 10.0 MiB committed");
  expect(report).toContain("Backend memory at peak RSS, profiled launch: RSS 228.0 MiB**\n- main thread: heap 1.0 MiB used of 30.0 MiB committed");
});

it("attributes the last requested growth even when both replies arrive backwards", async () => {
  const { output, result } = run("reverse");
  await result;
  const report = readFileSync(join(output, "checkpoint.md"), "utf8");
  expect(report).toContain("Live heap at peak, main: 3.0 MiB sampled");
  expect(report).toContain("Live heap at peak, worker-3-relay-dashboard-read-search: 5.0 MiB sampled");
  expect(report).toContain("Allocation profiles requested at RSS 228.0 MiB");
  expect(report).not.toContain("Live heap at peak, main: 2.0 MiB sampled");
});

it.each([["between", 128], ["quit peak", 132]] as const)("marks peak heap unmeasured for %s", async (scenario, rss) => {
  const initialExit = process.exitCode;
  const { output, result } = run(scenario);
  try {
    await result;
    expect(process.exitCode).toBe(1);
  } finally { process.exitCode = initialExit; }
  const report = readFileSync(join(output, "checkpoint.md"), "utf8");
  expect(report).toContain(`Backend memory at peak RSS, profiled launch: RSS ${String(rss)}.0 MiB, unmeasured`);
  expect(report).toContain("Backend memory at last growth, profiled launch: RSS 120.0 MiB");
  expect(report).toContain("| Backend worker heaps committed at peak RSS | MiB | n/a | n/a | n/a–n/a | 0 |  | unmeasured |");
  expect(report).toContain("| Backend RSS outside V8 heaps at peak RSS | MiB | n/a | n/a | n/a–n/a | 0 |  | unmeasured |");
});

it.each([["empty growth", "heap-peak-main.heapprofile"], ["empty finisher", "checkpoint-profile-samples-missing"], ["stale output", "checkpoint-output-not-empty"]])(
  "refuses %s before publishing either report", async (scenario, error) => {
    const { output, result } = run(scenario);
    await expect(result).rejects.toThrow(error);
    expect(existsSync(join(output, "report.json"))).toBe(false);
    expect(existsSync(join(output, "checkpoint.md"))).toBe(false);
  });

it.each([
  ["missing at quit", "attempts=3", "invalid heap sample 621", "samples=2 missing-node=1 duplicate-ordinal=0"],
  ["duplicate at quit", "attempts=1", "invalid heap sample 1", "samples=2 missing-node=0 duplicate-ordinal=1"],
  ["mixed at quit", "attempts=1", "invalid heap sample 1", "samples=3 missing-node=1 duplicate-ordinal=1"],
])("identifies %s in the rejected allocation profile", async (scenario, attempts, sample, counts) => {
  const { output, result } = run(scenario);
  await expect(result).rejects.toThrow(`heap-quit-main.heapprofile ${attempts}: profile: ${sample} ${counts}`);
  expect(existsSync(join(output, "report.json"))).toBe(false);
  expect(existsSync(join(output, "checkpoint.md"))).toBe(false);
});

it("numbers every attempt of a refused quit profile without naming a path or function", async () => {
  const { output, result } = run("changing at quit");
  const refusal = await result.then(() => "published", (error: unknown) => String(error));
  expect(refusal).toContain("heap-quit-main.heapprofile attempts=3: profile: invalid heap sample 900 samples=2 missing-node=1 duplicate-ordinal=0");
  expect(refusal).toContain([
    "attempt 1: samples=2 missing-node=1 missing-ordinal=621 max-ordinal=621 missing-node-id=3 max-tree-node-id=2",
    "attempt 2: samples=3 missing-node=2 missing-ordinal=5 max-ordinal=700 missing-node-id=0 max-tree-node-id=2",
    "attempt 3: samples=2 missing-node=1 missing-ordinal=900 max-ordinal=950 missing-node-id=12 max-tree-node-id=2",
  ].join("; "));
  expect(refusal).not.toContain(output);
  expect(refusal).not.toContain("keep");
  expect(existsSync(join(output, "report.json"))).toBe(false);
  expect(existsSync(join(output, "checkpoint.md"))).toBe(false);
});

it("reports both allocation profiles for workers with identical titles", async () => {
  const { output, result } = run("same title");
  await result;
  const report = readFileSync(join(output, "checkpoint.md"), "utf8");
  expect(report).toContain("Live heap at ready, worker-7-relay-dashboard-read-search: 1.0 MiB sampled");
  expect(report).toContain("Live heap at ready, worker-8-relay-dashboard-read-search: 2.0 MiB sampled");
});

it("reports ready and peak heap figures when the ready read completes last", async () => {
  const { output, result } = run("ready last");
  await result;
  const report = readFileSync(join(output, "checkpoint.md"), "utf8");
  expect(report).toContain("Backend memory at ready, profiled launch: RSS 100.0 MiB");
  expect(report).toContain("Backend memory at peak RSS, profiled launch: RSS 120.0 MiB");
  expect(report).toContain("| Backend worker heaps committed at ready | MiB | 3.0 |");
  expect(report).toContain("| Backend worker heaps committed at peak RSS | MiB | 9.0 |");
  expect(report).toContain("| Backend RSS outside V8 heaps at ready | MiB | 87.0 |");
  expect(report).toContain("| Backend RSS outside V8 heaps at peak RSS | MiB | 101 |");
});

it.each(["no lane", "exited"])("ignores valid leftover profiles for %s", async scenario => {
  const { output, result } = run(scenario);
  writeFileSync(join(output, "lane-search-99.cpuprofile"), JSON.stringify(cpu));
  writeFileSync(join(output, "heap-ready-worker-99.heapprofile"), JSON.stringify(heap));
  await result;
  const report = readFileSync(join(output, "checkpoint.md"), "utf8");
  expect(report).not.toContain("Read lane search-99");
  expect(report).not.toContain("Live heap at ready, worker-99");
  expect(report).toContain("Live heap at ready, main");
  if (scenario === "exited") expect(report).toContain("Read lane search-1");
});

it.each(["abort", "timeout"])("cleans up a screen profile without a stop reply on %s before writing reports", async reason => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { output, result, stop, cdp, ended, closed } = run(`unfinished ${reason}`);
  await Promise.race([ended, result]);
  const failure = expect(result).rejects.toThrow("checkpoint-screen-profile-incomplete: queue.cpuprofile");
  if (reason === "abort") stop.abort();
  else await vi.advanceTimersByTimeAsync(60_000);
  await failure;
  expect(closed).toHaveBeenCalledOnce();
  expect(cdp.send.mock.calls.map(([method]) => method)).toEqual(["Profiler.enable", "Profiler.start", "Profiler.stop"]);
  expect(existsSync(join(output, "report.json"))).toBe(false);
  expect(existsSync(join(output, "checkpoint.md"))).toBe(false);
});

it.each([
  ["lane", "lane-search-2.cpuprofile"], ["worker", "heap-ready-worker-3-relay-dashboard-read-search.heapprofile"],
  ["statistics", "checkpoint-heap-worker-read-failed"], ["rejected peak", "heap-peak-main.heapprofile"],
  ["unanswered peak", "heap-peak-main.heapprofile"], ["rejected quit", "heap-quit-main.heapprofile"],
  ["unanswered quit", "heap-quit-main.heapprofile"],
])("blocks both checkpoint reports for incomplete %s capture", async (scenario, missing) => {
  const { output, result } = run(scenario);
  await expect(result).rejects.toThrow("checkpoint-captures-incomplete");
  await expect(result).rejects.toThrow(missing);
  expect(existsSync(join(output, "report.json"))).toBe(false);
  expect(existsSync(join(output, "checkpoint.md"))).toBe(false);
  if (scenario === "lane") expect(existsSync(join(output, "lane-search-1.cpuprofile"))).toBe(true);
});

it.each(["exited", "no lane"])("publishes a checkpoint without a peak request for %s", async scenario => {
  const { output, result } = run(scenario);
  await result;
  expect(existsSync(join(output, "report.json"))).toBe(true);
  expect(existsSync(join(output, "checkpoint.md"))).toBe(true);
  expect(existsSync(join(output, "heap-peak-main.heapprofile"))).toBe(false);
});

it("records the three peak-RSS heap rows when V8 first answers both growth profiles with a sample outside the tree", async () => {
  const initialExit = process.exitCode;
  const { output, result } = run("orphan peak");
  try {
    await result;
    expect(process.exitCode).toBe(initialExit);
  } finally { process.exitCode = initialExit; }
  const report = readFileSync(join(output, "checkpoint.md"), "utf8");
  expect(report).toContain("| Backend main heap committed at peak RSS | MiB | 20.0 |");
  expect(report).toContain("| Backend worker heaps committed at peak RSS | MiB | 3.0 |");
  expect(report).toContain("| Backend RSS outside V8 heaps at peak RSS | MiB | 141 |");
  expect(report).toContain("Live heap at peak, main: 0.0 MiB sampled");
  expect(report).toContain("Live heap at peak, worker-3-relay-dashboard-read-search: 2.0 MiB sampled");
});
