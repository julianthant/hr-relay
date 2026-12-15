import { laneTrace } from "../../src/backend/storage/sqlite/lane-close-trace.js";
import { Session } from "node:inspector";
import { z } from "zod";
import { createLedger, requestCapture, requireCaptures, saveProfile, type Capture, type CaptureContext, type Ledger } from "./dashboard-checkpoint-captures.js";
import { hasOnlyMissingNodeSamples } from "./dashboard-checkpoint-heap-report.js";

const readStepBytes = 16 * 1024 * 1024;
const captureStepBytes = 64 * 1024 * 1024;
const liveObjectsOnly = { includeObjectsCollectedByMajorGC: false, includeObjectsCollectedByMinorGC: false };
const profileAttempts = 3;
const HEAP_PROFILE_FILE = /^heap-(ready|peak|quit)-(?:\d+-)?([\w-]+)\.heapprofile$/u;

const bytes = z.int().nonnegative();
export const HeapBreakdownSchema = z.strictObject({
  rssBytes: bytes, heapUsedBytes: bytes, heapTotalBytes: bytes, externalBytes: bytes, arrayBuffersBytes: bytes,
  workers: z.array(z.strictObject({ name: z.string(), heapUsedBytes: bytes, heapTotalBytes: bytes, externalBytes: bytes })),
});
export type HeapBreakdown = z.infer<typeof HeapBreakdownSchema>;
type HeapMoment = "ready" | "peak" | "quit";
type HeapWorker = {
  readonly threadId: number; readonly threadName: string | null;
  getHeapStatistics(): Promise<{ used_heap_size: number; total_heap_size: number; external_memory: number }>;
};
const WorkerReplySchema = z.object({ id: z.int().optional(), result: z.object({ profile: z.unknown().optional() }).optional() });

export function heapProfileFile(name: string): { moment: HeapMoment; thread: string } | undefined {
  const match = HEAP_PROFILE_FILE.exec(name);
  const moment = z.enum(["ready", "peak", "quit"]).safeParse(match?.[1]);
  return match?.[2] === undefined || !moment.success ? undefined : { moment: moment.data, thread: match[2] };
}

export const heapThreadSlug = (title: string) => title.replaceAll(/[^\w]+/gu, "-").replaceAll(/^-|-$/gu, "");

async function readWorker(worker: HeapWorker, captures: Ledger, context: CaptureContext): Promise<HeapBreakdown["workers"][number] | undefined> {
  const entry = requestCapture(captures, `worker-${String(worker.threadId)} statistics`, "worker statistics", context);
  try {
    const stats = await worker.getHeapStatistics();
    const reading = { name: worker.threadName ?? `thread-${String(worker.threadId)}`, heapUsedBytes: stats.used_heap_size,
      heapTotalBytes: stats.total_heap_size, externalBytes: stats.external_memory };
    entry.data = reading;
    entry.state = "measured";
    return reading;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ERR_WORKER_NOT_RUNNING") {
      entry.state = "worker exited before sampling";
      return undefined;
    }
    entry.state = "rejected";
    throw new Error("checkpoint-heap-worker-read-failed", { cause });
  }
}

export async function readHeapBreakdown(workers: Iterable<HeapWorker>, captures: Ledger = createLedger(), context?: CaptureContext, memory = process.memoryUsage()): Promise<HeapBreakdown> {
  const { rss, heapUsed, heapTotal, external, arrayBuffers } = memory;
  const readings = await Promise.all([...workers].map(worker => readWorker(worker, captures, context ?? { role: "standalone", rssBytes: rss })));
  return { rssBytes: rss, heapUsedBytes: heapUsed, heapTotalBytes: heapTotal, externalBytes: external, arrayBuffersBytes: arrayBuffers,
    workers: readings.filter(entry => entry !== undefined) };
}

function trackWorkers(): Set<HeapWorker> {
  const workers = new Set<HeapWorker>();
  process.on("worker", worker => {
    workers.add(worker);
    worker.once("exit", () => { workers.delete(worker); });
  });
  return workers;
}

type ProfileRequest = (deliver: (profile: unknown) => void) => void;

function collectProfile(directory: string, entry: Capture, request: ProfileRequest, attempt = 1): void {
  entry.data = { attempts: attempt };
  let returned = false, retry = false;
  const again = () => { collectProfile(directory, entry, request, attempt + 1); };
  request(profile => {
    if (attempt === profileAttempts || !hasOnlyMissingNodeSamples(profile)) saveProfile(directory, entry, profile);
    else if (returned) again();
    else retry = true;
  });
  returned = true;
  if (retry) again();
}

function startHeapSampling(directory: string, captures: Ledger) {
  const session = new Session();
  session.connect();
  const workers = new Map<string, string>(), replies = new Map<number, (profile: unknown) => void>();
  let sent = 0, growth = 0;
  const send = (sessionId: string, method: string, params: object = {}, deliver?: (profile: unknown) => void) => {
    sent += 1;
    if (deliver !== undefined) replies.set(sent, deliver);
    session.post("NodeWorker.sendMessageToWorker", { sessionId, message: JSON.stringify({ id: sent, method, params }) });
  };
  session.on("NodeWorker.attachedToWorker", ({ params }) => {
    const { workerId, title } = params.workerInfo;
    const name = title.replace(/^\[worker \d+\]\s*/u, "");
    workers.set(params.sessionId, heapThreadSlug(`worker-${workerId}-${name}`));
    send(params.sessionId, "HeapProfiler.startSampling", liveObjectsOnly);
    send(params.sessionId, "Runtime.runIfWaitingForDebugger");
  });
  session.on("NodeWorker.detachedFromWorker", ({ params }) => { workers.delete(params.sessionId); });
  session.on("NodeWorker.receivedMessageFromWorker", ({ params }) => {
    const reply = WorkerReplySchema.parse(JSON.parse(params.message));
    const deliver = reply.id === undefined ? undefined : replies.get(reply.id);
    if (reply.id === undefined || deliver === undefined) return;
    replies.delete(reply.id);
    deliver(reply.result?.profile);
  });
  session.post("HeapProfiler.startSampling", liveObjectsOnly);
  session.post("NodeWorker.enable", { waitForDebuggerOnStart: true });
  return (moment: HeapMoment, context: CaptureContext) => {
    if (moment === "peak") growth += 1;
    const label = moment === "peak" && growth > 1 ? `peak-${String(growth)}` : moment;
    const entry = requestCapture(captures, `heap-${label}-main.heapprofile`, "file", context);
    if (moment !== "quit") {
      for (const [sessionId, thread] of workers) {
        const worker = requestCapture(captures, `heap-${label}-${thread}.heapprofile`, "worker profile", context);
        collectProfile(directory, worker, deliver => {
          laneTrace(`heap ${label} sent ${thread}`);
          send(sessionId, "HeapProfiler.getSamplingProfile", {}, profile => { laneTrace(`heap ${label} reply ${thread}`); deliver(profile); });
        });
      }
    }
    collectProfile(directory, entry, deliver => {
      session.post("HeapProfiler.getSamplingProfile", (error, result) => { deliver(error === null ? result.profile : undefined); });
    });
  };
}

export function createHeapProbe(options: { directory: string; profiled: boolean; captures?: Ledger; read?: (context: CaptureContext, memory: NodeJS.MemoryUsage) => Promise<HeapBreakdown> }) {
  const captures = options.captures ?? createLedger();
  const read = options.read ?? readHeapBreakdown.bind(undefined, trackWorkers(), captures);
  const capture = options.profiled ? startHeapSampling(options.directory, captures) : undefined;
  let growth = 0, readAt = 0, capturedAt = 0;
  const readNow = (context: CaptureContext, memory: NodeJS.MemoryUsage) => {
    if (context.role !== "peak") readAt = context.rssBytes;
    const entry = requestCapture(captures, "checkpoint-heap-read-pending", "heap read", context);
    const reading = read(context, memory).then(breakdown => {
      entry.data = breakdown;
      entry.state = "measured";
    });
    void reading.catch((cause: unknown) => {
      entry.state = "rejected";
      entry.name = cause instanceof Error && cause.message === "checkpoint-heap-worker-read-failed" ? cause.message : "checkpoint-heap-read-failed";
    });
    return reading;
  };
  return {
    ready(memory: NodeJS.MemoryUsage) {
      const { rss: rssBytes } = memory;
      capturedAt = rssBytes;
      const context = { role: "ready", rssBytes };
      capture?.("ready", context);
      return readNow(context, memory);
    },
    rss(memory: NodeJS.MemoryUsage) {
      const { rss: rssBytes } = memory;
      const allocate = capture !== undefined && rssBytes - capturedAt >= captureStepBytes;
      if (!allocate && rssBytes - readAt < readStepBytes) return undefined;
      growth += 1;
      const context = { role: `growth-${String(growth)}`, rssBytes };
      if (allocate) {
        capturedAt = rssBytes;
        capture("peak", context);
      }
      return rssBytes - readAt >= readStepBytes ? readNow(context, memory) : undefined;
    },
    peak(memory: NodeJS.MemoryUsage) { return readNow({ role: "peak", rssBytes: memory.rss }, memory); },
    quit(rssBytes = process.memoryUsage.rss()) { capture?.("quit", { role: "quit", rssBytes }); },
    result() {
      requireCaptures(captures);
      const readings = captures.entries.filter(entry => entry.kind === "heap read").map(entry => HeapBreakdownSchema.parse(entry.data));
      return { heapReady: readings[0], heapPeak: readings.toSorted((a, b) => b.rssBytes - a.rssBytes)[0] };
    },
  };
}

export function heapReadings(entries: readonly Capture[], peak: number) {
  const reads = entries.filter(entry => entry.kind === "heap read" && entry.state === "measured").map(entry => {
    if (entry.rssBytes === null) throw new Error(`checkpoint-heap-rss-missing: ${entry.id}`);
    const data = HeapBreakdownSchema.parse(entry.data);
    if (data.rssBytes !== entry.rssBytes) throw new Error(`checkpoint-heap-rss-mismatch: ${entry.id}`);
    return { role: entry.role, data };
  });
  const ready = reads.find(entry => entry.role === "ready");
  const growth = reads.findLast(entry => entry.role.startsWith("growth-"));
  const highest = reads.findLast(entry => entry.data.rssBytes === peak);
  return { heapReady: ready?.data, heapPeak: highest?.data ?? null, heapGrowth: growth?.data };
}
