import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Capture } from "../../../scripts/bench/dashboard-checkpoint-captures.js";
import { createHeapProbe, readHeapBreakdown } from "../../../scripts/bench/dashboard-checkpoint-heap.js";
import { runCheckpointCommand } from "../../../scripts/bench/dashboard-checkpoint-run.js";
import { CHECKPOINT_SCREENS, checkpointTraceFile } from "../../../scripts/bench/dashboard-checkpoint-screens.js";
import { CHECKPOINT_FINISHER_FILE, CHECKPOINT_FINISHER_PROFILE_FILE, CHECKPOINT_PROBE_FILE, startBackendProfile } from "../../../scripts/bench/dashboard-checkpoint-serve.js";

const browser = vi.hoisted(() => vi.fn());
vi.mock("../../../scripts/bench/clone-browser.js", () => ({ withBenchBrowser: browser }));
vi.mock("../../../scripts/bench/dashboard-checkpoint-store.js", () => ({
  withCheckpointStore: (_mode: unknown, use: (store: object) => Promise<unknown>) => use({ workspace: "unused", retainClone: vi.fn() }),
}));
vi.mock("../../../src/backend/storage/maintenance/shutdown-backup-launch.js", () => ({ hasPendingShutdownBackup: () => false }));

const frame = { functionName: "(root)", url: "", lineNumber: 0, columnNumber: 0 };
const cpu = { startTime: 1, endTime: 2, samples: [1], timeDeltas: [1], nodes: [{ id: 1, callFrame: frame }] };
const heap = { head: { callFrame: frame, selfSize: 0, children: [] } };
const traceEvents = [
  { pid: 1, id: 1, name: "Profile", args: { data: { startTime: 1 } } },
  { pid: 1, id: 1, name: "ProfileChunk", args: { data: { cpuProfile: { nodes: cpu.nodes, samples: [1] }, timeDeltas: [1] } } },
];
const outputs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const path of outputs.splice(0)) rmSync(path, { recursive: true, force: true });
});

function attach(session: Session, sessionId: string) {
  const workerInfo = { workerId: sessionId, type: "worker", title: "relay-dashboard-read-search", url: "" };
  session.emit("NodeWorker.attachedToWorker", { method: "NodeWorker.attachedToWorker", params: { sessionId, workerInfo, waitingForDebugger: true } });
}

function inspector(scenario: string) {
  const sessions: Session[] = [];
  let main = 0;
  vi.spyOn(Session.prototype, "connect").mockImplementation(function (this: Session) {
    sessions.push(this);
    const post = (method: string, params: Record<string, unknown> | ((error: Error | null, result: object) => void)) => {
      if (typeof params === "function") {
        if (method === "Profiler.stop") return params(null, { profile: cpu });
        main += 1;
        if (main === 2 && scenario.startsWith("unanswered")) return;
        params(main === 2 && scenario.startsWith("rejected") ? new Error("failed") : null, { profile: heap });
      } else if (method === "NodeWorker.sendMessageToWorker") {
        reply(this, params, scenario);
      }
    };
    Object.defineProperty(this, "post", { value: post });
  });
  return sessions;
}

function reply(session: Session, params: Record<string, unknown>, scenario: string) {
  const sessionId = z.string().parse(params.sessionId);
  const { method, id } = z.object({ method: z.string(), id: z.int() }).parse(JSON.parse(z.string().parse(params.message)));
  if (method !== "Profiler.stop" && method !== "HeapProfiler.getSamplingProfile") return;
  if (method === "Profiler.stop" && sessionId === "2" && scenario === "lane") return;
  if (method === "HeapProfiler.getSamplingProfile" && scenario === "worker") return;
  const message = JSON.stringify({ id, result: { profile: method === "Profiler.stop" ? cpu : heap } });
  session.emit("NodeWorker.receivedMessageFromWorker", { method: "NodeWorker.receivedMessageFromWorker", params: { sessionId, message } });
}

function read(scenario: string, captures: Capture[]) {
  const getHeapStatistics = () => {
    if (scenario === "statistics") return Promise.reject(new Error("live read failed"));
    if (scenario === "exited") return Promise.reject(Object.assign(new Error("gone"), { code: "ERR_WORKER_NOT_RUNNING" }));
    return Promise.resolve({ used_heap_size: 1, total_heap_size: 2, external_memory: 0 });
  };
  return readHeapBreakdown([{ threadId: 1, threadName: "test", getHeapStatistics }], captures);
}

async function sample(directory: string, scenario: string, captures: Capture[]) {
  const profiled = directory.includes("relay-checkpoint-profiled-");
  const sessions = profiled ? inspector(scenario) : [];
  const profile = profiled ? startBackendProfile(directory, captures) : undefined;
  let reading = scenario === "exited" ? "exited" : "ok";
  const probe = createHeapProbe({ directory, profiled, captures, read: () => read(reading, captures) });
  if (profiled) {
    if (scenario !== "no lane") attach(sessions[0], "1");
    if (scenario === "lane") attach(sessions[0], "2");
    if (scenario === "worker") attach(sessions[1], "3");
  }
  await probe.ready(1);
  if (profiled && scenario === "statistics") {
    reading = "statistics";
    await expect(probe.rss(20_000_000)).rejects.toThrow("checkpoint-heap-worker-read-failed");
  }
  if (scenario.endsWith("peak")) await probe.rss(100_000_000);
  profile?.stopLanes();
  probe.quit();
  profile?.write();
  return probe.result();
}

async function launch(directory: string, scenario: string) {
  const captures: Capture[] = [];
  const stats = await sample(directory, scenario, captures);
  const probe = { pid: 1, readyEpochMs: 100, quitEpochMs: 200, quitMs: 1, rssReadyBytes: 1, rssPeakBytes: 2, rssQuitBytes: 1,
    stalls: [], ...stats, profileStartEpochMs: 1 };
  const write = (file: string, data: unknown) => writeFileSync(join(directory, file), JSON.stringify(data));
  write(CHECKPOINT_PROBE_FILE, { captures, probe });
  write(CHECKPOINT_FINISHER_FILE, { pid: 2 ** 22 + 1, endEpochMs: 210, code: 0 });
  write("finisher.pid", 1);
  write(CHECKPOINT_FINISHER_PROFILE_FILE, cpu);
  const reads = CHECKPOINT_SCREENS.flatMap(screen => ["first", "warm"].map(read => ({ screen, read, startEpochMs: 101, endEpochMs: 105, ms: 4 })));
  return { reads, longTasks: [], dayStream: { requestEpochMs: 102, responseEpochMs: 103 } };
}

function run(scenario: string) {
  const output = mkdtempSync(join(tmpdir(), "checkpoint-run-"));
  outputs.push(output);
  for (const screen of CHECKPOINT_SCREENS) writeFileSync(join(output, checkpointTraceFile(screen)), JSON.stringify({ traceEvents }));
  browser.mockImplementation(({ probeSocket }: { probeSocket: string }) => launch(probeSocket, scenario));
  const result = runCheckpointCommand({ kind: "copy", profile: "development" }, {
    shape: "tsx", output, runs: 1, warmReads: 1, signal: AbortSignal.timeout(5000),
  });
  return { output, result };
}

it.each([
  ["lane", "lane-search-2.cpuprofile"], ["worker", "heap-ready-relay-dashboard-read-search.heapprofile"],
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
