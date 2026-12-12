import { writeFileSync } from "node:fs";
import { Session } from "node:inspector";
import { join } from "node:path";
import { z } from "zod";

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

async function readWorker(worker: HeapWorker): Promise<HeapBreakdown["workers"][number] | undefined> {
  try {
    const stats = await worker.getHeapStatistics();
    return { name: worker.threadName ?? `thread-${String(worker.threadId)}`, heapUsedBytes: stats.used_heap_size,
      heapTotalBytes: stats.total_heap_size, externalBytes: stats.external_memory };
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ERR_WORKER_NOT_RUNNING") return undefined;
    throw new Error("checkpoint-heap-worker-read-failed", { cause });
  }
}

export async function readHeapBreakdown(workers: Iterable<HeapWorker>): Promise<HeapBreakdown> {
  const { rss, heapUsed, heapTotal, external, arrayBuffers } = process.memoryUsage();
  const readings = await Promise.all([...workers].map(readWorker));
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

function startHeapSampling(directory: string, pending: Map<number, string>) {
  const session = new Session();
  session.connect();
  const workers = new Map<string, string>();
  let sent = 0;
  const write = (file: string, profile: unknown) => { writeFileSync(join(directory, file), JSON.stringify(profile), { mode: 0o600 }); };
  const send = (sessionId: string, method: string, params: object = {}, file?: string) => {
    sent += 1;
    if (file !== undefined) pending.set(sent, file);
    session.post("NodeWorker.sendMessageToWorker", { sessionId, message: JSON.stringify({ id: sent, method, params }) });
  };
  session.on("NodeWorker.attachedToWorker", ({ params }) => {
    workers.set(params.sessionId, heapThreadSlug(params.workerInfo.title));
    send(params.sessionId, "HeapProfiler.startSampling", liveObjectsOnly);
    send(params.sessionId, "Runtime.runIfWaitingForDebugger");
  });
  session.on("NodeWorker.detachedFromWorker", ({ params }) => { workers.delete(params.sessionId); });
  session.on("NodeWorker.receivedMessageFromWorker", ({ params }) => {
    const reply = WorkerReplySchema.parse(JSON.parse(params.message));
    const file = reply.id === undefined ? undefined : pending.get(reply.id);
    if (reply.id === undefined || file === undefined) return;
    if (reply.result?.profile === undefined) throw new Error("checkpoint-heap-worker-profile-missing");
    write(file, reply.result.profile);
    pending.delete(reply.id);
  });
  session.post("HeapProfiler.startSampling", liveObjectsOnly);
  session.post("NodeWorker.enable", { waitForDebuggerOnStart: true });
  return (moment: HeapMoment) => {
    session.post("HeapProfiler.getSamplingProfile", (error, result) => {
      if (error !== null) throw new Error("checkpoint-heap-profile-failed");
      write(`heap-${moment}-main.heapprofile`, result.profile);
    });
    if (moment === "quit") return;
    for (const [sessionId, thread] of workers) send(sessionId, "HeapProfiler.getSamplingProfile", {}, `heap-${moment}-${thread}.heapprofile`);
  };
}

export function createHeapProbe(options: { directory: string; profiled: boolean; read?: () => Promise<HeapBreakdown> }) {
  const read = options.read ?? readHeapBreakdown.bind(undefined, trackWorkers());
  const pendingProfiles = new Map<number, string>();
  const capture = options.profiled ? startHeapSampling(options.directory, pendingProfiles) : undefined;
  let ready: HeapBreakdown | undefined, peak: HeapBreakdown | undefined, readAt = 0, capturedAt = 0;
  let pending = 0, failure: Error | undefined;
  const readNow = (rssBytes: number) => {
    readAt = rssBytes;
    pending += 1;
    const reading = read().then(breakdown => {
      pending -= 1;
      ready ??= breakdown;
      if (peak === undefined || breakdown.rssBytes > peak.rssBytes) peak = breakdown;
    });
    void reading.catch((cause: unknown) => {
      pending -= 1;
      failure ??= cause instanceof Error ? cause : new Error("checkpoint-heap-read-failed", { cause });
    });
    return reading;
  };
  return {
    ready(rssBytes: number) {
      capturedAt = rssBytes;
      capture?.("ready");
      return readNow(rssBytes);
    },
    rss(rssBytes: number) {
      if (capture !== undefined && rssBytes - capturedAt >= captureStepBytes) {
        capturedAt = rssBytes;
        capture("peak");
      }
      return rssBytes - readAt >= readStepBytes ? readNow(rssBytes) : undefined;
    },
    quit() { capture?.("quit"); },
    result() {
      if (failure !== undefined) throw failure;
      if (pending > 0) throw new Error("checkpoint-heap-read-pending");
      if (pendingProfiles.size > 0) throw new Error("checkpoint-heap-worker-profile-pending");
      return { heapReady: ready, heapPeak: peak };
    },
  };
}
