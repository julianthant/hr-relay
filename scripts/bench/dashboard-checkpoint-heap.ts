import { Session } from "node:inspector";
import { z } from "zod";
import { requestCapture, requireCaptures, saveProfile, type Capture } from "./dashboard-checkpoint-captures.js";

const readStepBytes = 16 * 1024 * 1024;
const captureStepBytes = 64 * 1024 * 1024;
const liveObjectsOnly = { includeObjectsCollectedByMajorGC: false, includeObjectsCollectedByMinorGC: false };
const HEAP_PROFILE_FILE = /^heap-(ready|peak|quit)-([\w-]+)\.heapprofile$/u;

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

async function readWorker(worker: HeapWorker, captures: Capture[]): Promise<HeapBreakdown["workers"][number] | undefined> {
  const entry = requestCapture(captures, `worker-${String(worker.threadId)} statistics`, "worker statistics");
  try {
    const stats = await worker.getHeapStatistics();
    entry.state = "measured";
    return { name: worker.threadName ?? `thread-${String(worker.threadId)}`, heapUsedBytes: stats.used_heap_size,
      heapTotalBytes: stats.total_heap_size, externalBytes: stats.external_memory };
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ERR_WORKER_NOT_RUNNING") {
      entry.state = "worker exited before sampling";
      return undefined;
    }
    entry.state = "rejected";
    throw new Error("checkpoint-heap-worker-read-failed", { cause });
  }
}

export async function readHeapBreakdown(workers: Iterable<HeapWorker>, captures: Capture[] = []): Promise<HeapBreakdown> {
  const { rss, heapUsed, heapTotal, external, arrayBuffers } = process.memoryUsage();
  const readings = await Promise.all([...workers].map(worker => readWorker(worker, captures)));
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

function startHeapSampling(directory: string, captures: Capture[]) {
  const session = new Session();
  session.connect();
  const workers = new Map<string, string>(), replies = new Map<number, Capture>();
  let sent = 0;
  const send = (sessionId: string, method: string, params: object = {}, file?: string) => {
    sent += 1;
    if (file !== undefined) replies.set(sent, requestCapture(captures, file, "worker profile"));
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
    const entry = reply.id === undefined ? undefined : replies.get(reply.id);
    if (reply.id === undefined || entry === undefined) return;
    replies.delete(reply.id);
    saveProfile(directory, entry, reply.result?.profile);
  });
  session.post("HeapProfiler.startSampling", liveObjectsOnly);
  session.post("NodeWorker.enable", { waitForDebuggerOnStart: true });
  return (moment: HeapMoment) => {
    const entry = requestCapture(captures, `heap-${moment}-main.heapprofile`);
    session.post("HeapProfiler.getSamplingProfile", (error, result) => {
      saveProfile(directory, entry, error === null ? result.profile : undefined);
    });
    if (moment === "quit") return;
    for (const [sessionId, thread] of workers) send(sessionId, "HeapProfiler.getSamplingProfile", {}, `heap-${moment}-${thread}.heapprofile`);
  };
}

export function createHeapProbe(options: { directory: string; profiled: boolean; captures?: Capture[]; read?: () => Promise<HeapBreakdown> }) {
  const captures: Capture[] = options.captures === undefined ? [] : options.captures;
  const read = options.read ?? readHeapBreakdown.bind(undefined, trackWorkers(), captures);
  const capture = options.profiled ? startHeapSampling(options.directory, captures) : undefined;
  let ready: HeapBreakdown | undefined, peak: HeapBreakdown | undefined, readAt = 0, capturedAt = 0;
  const readNow = (rssBytes: number, moment: "ready" | "peak") => {
    readAt = rssBytes;
    const entry = requestCapture(captures, "checkpoint-heap-read-pending", "heap read");
    const reading = read().then(breakdown => {
      entry.state = "measured";
      if (moment === "ready") ready = breakdown;
      if (peak === undefined || breakdown.rssBytes > peak.rssBytes) peak = breakdown;
    });
    void reading.catch((cause: unknown) => {
      entry.state = "rejected";
      entry.name = cause instanceof Error && cause.message === "checkpoint-heap-worker-read-failed" ? cause.message : "checkpoint-heap-read-failed";
    });
    return reading;
  };
  return {
    ready(rssBytes: number) {
      capturedAt = rssBytes;
      capture?.("ready");
      return readNow(rssBytes, "ready");
    },
    rss(rssBytes: number) {
      if (capture !== undefined && rssBytes - capturedAt >= captureStepBytes) {
        capturedAt = rssBytes;
        capture("peak");
      }
      return rssBytes - readAt >= readStepBytes ? readNow(rssBytes, "peak") : undefined;
    },
    quit() { capture?.("quit"); },
    result() {
      if (options.captures === undefined) requireCaptures(captures);
      return { heapReady: ready, heapPeak: peak };
    },
  };
}
