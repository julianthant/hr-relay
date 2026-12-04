import { resolve } from "node:path";
import { Worker, type WorkerOptions } from "node:worker_threads";
import { z } from "zod";
import { workerBootstrapEnvironment } from "../../../models/config/secrets.js";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import { backendEntry, workerExecArgv } from "../../app/host/backend-entry.js";
import { retainAuthoritySourceClosure } from "../source-closure.js";
import { LogWriterReplySchema, logAppendError, type LogAppendReceipt, type LogAppendResult, type LogAppendSuccess, type DebugTimelineAppend, type LogMutation, type LogWriterRequest } from "./log-mutations.js";

const REPLY_DEADLINE_MS = 30_000;
const EXIT_PROOF_MS = 5_000;
const ThreadReplySchema = LogWriterReplySchema.or(z.strictObject({ kind: z.literal("reconciling") }));

type Pending = {
  request: Exclude<LogWriterRequest, { kind: "state-version" }>;
  settle?(result?: LogAppendResult): void;
  reject?(error: Error): void;
};
type CommitReply = Extract<ReturnType<typeof LogWriterReplySchema.parse>, { kind: "committed" }>;
type CommitWaiter = { through: number; committed(): void; failed(error: Error): void };
type TimelineListener = (notes: readonly TimelineEventRecord[]) => void;
interface LogWriterOptions {
  statePath: string;
  root: string;
  onFault(error: Error): void;
  maxWaitMs?: number;
  createWorker?: (entry: URL, options: WorkerOptions) => Worker;
}

function createLogWriterThread(input: LogWriterOptions, maxWaitMs: number, through: number): Worker {
  const { createWorker } = input;
  const entry = backendEntry(new URL("./log-writer-thread.js", import.meta.url));
  const options = { name: "relay-log-writer", execArgv: workerExecArgv(), env: workerBootstrapEnvironment(),
    workerData: { statePath: input.statePath, root: input.root, maxWaitMs, through } };
  return createWorker === undefined ? new Worker(entry, options) : createWorker(entry, options);
}

const activeWriters = new Map<string, LogWriter>();

function matchReceipts(pending: Map<number, Pending>, through: number, rows: readonly LogAppendReceipt[]) {
  const committed: [number, Pending][] = [];
  const results = new Map(rows.map(row => [row.sequence, row]));
  let appends = 0;
  for (const entry of pending) {
    const [sequence, { request }] = entry;
    if (sequence > through) break;
    committed.push(entry);
    if (request.kind !== "append" || request.mutation.kind !== "append") continue;
    appends++;
    if (results.get(sequence)?.eventId !== request.mutation.record.eventId) throw new Error("log-writer-row-acknowledgment-invalid");
  }
  if (results.size !== rows.length || results.size !== appends) throw new Error("log-writer-row-acknowledgment-invalid");
  return { committed, results };
}

function updatesTimeline([, { request }]: [number, Pending]): boolean {
  if (request.kind !== "append") return request.kind === "reconcile";
  const { mutation } = request;
  return mutation.kind === "purge-runs" || (mutation.kind === "prune" && mutation.timelineBefore !== undefined)
    || (mutation.kind === "append" && mutation.record.payload.kind !== "debug");
}

export function activeLogWriter(statePath: string): LogWriter | undefined {
  return activeWriters.get(resolve(statePath));
}

async function proveExit(exited: Promise<void>, worker: Worker, failure: Error): Promise<void> {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    deadline.reject(retainAuthoritySourceClosure([failure], { nativeResource: worker }));
  }, EXIT_PROOF_MS);
  try { await Promise.race([exited, deadline.promise]); }
  finally { clearTimeout(timer); }
}

function settleCommit({ committed, results }: ReturnType<typeof matchReceipts>, reply: CommitReply,
  listeners: ReadonlySet<TimelineListener>, waiters: Set<CommitWaiter>): void {
  for (const [sequence, entry] of committed) entry.settle?.(results.get(sequence)?.result);
  if (listeners.size > 0 && committed.some(updatesTimeline)) {
    for (const listener of listeners) queueMicrotask(() => listener(reply.notes));
  }
  for (const waiter of waiters) {
    if (waiter.through > reply.through) continue;
    waiters.delete(waiter);
    waiter.committed();
  }
}

function releaseSamples(samples: Map<number, (version: string | undefined) => void>): void {
  for (const settle of samples.values()) settle(undefined);
  samples.clear();
}

type SendLogRequest = (request: LogWriterRequest) => void;
type ActiveThreadReply = Extract<ReturnType<typeof ThreadReplySchema.parse>, { kind: "committed" | "state-version" }>;

function observeWriterThread(worker: Worker, ports: {
  onFault(): void;
  onReconcile(): void;
  onReady(send: SendLogRequest): void;
  onReply(reply: ActiveThreadReply): void;
  onExit(code: number, fault: unknown, ready: boolean): void;
}) {
  let fault: unknown, interrupted = false;
  let phase: "starting" | "reconciling" | "ready" = "starting";
  const recordFault = (error: unknown) => { fault ??= error; ports.onFault(); };
  const interrupt = (error: unknown) => {
    recordFault(error);
    if (interrupted) return;
    interrupted = true;
    void worker.terminate().catch(() => {}); // Only the exit event proves closure.
  };
  const send: SendLogRequest = request => {
    try { worker.postMessage(request); }
    catch (error) { interrupt(error); }
  };
  worker.on("error", recordFault);
  worker.on("messageerror", interrupt);
  worker.on("exit", code => ports.onExit(code, fault, phase === "ready"));
  worker.on("message", (raw: unknown) => {
    if (fault !== undefined) return;
    try {
      const reply = ThreadReplySchema.parse(raw);
      if (reply.kind === "reconciling") {
        if (phase !== "starting") throw new Error("log-writer-unexpected-reconciling");
        phase = "reconciling";
        ports.onReconcile();
      } else if (reply.kind === "ready") {
        if (phase === "ready") throw new Error("log-writer-duplicate-ready");
        phase = "ready";
        ports.onReady(send);
      } else {
        if (phase !== "ready") throw new Error("log-writer-reply-before-ready");
        ports.onReply(reply);
      }
    } catch (error) { interrupt(error); }
  });
  return interrupt;
}

export function startLogWriter(input: LogWriterOptions) {
  const maxWaitMs = input.maxWaitMs ?? 250;
  const statePath = resolve(input.statePath);
  if (activeWriters.has(statePath)) throw new Error("log-writer-already-active");
  const ready = Promise.withResolvers<void>();
  void ready.promise.catch(() => {});
  const exited = Promise.withResolvers<void>();
  const faulted = Promise.withResolvers<void>();
  const pending = new Map<number, Pending>();
  const waiters = new Set<CommitWaiter>();
  const timelineListeners = new Set<TimelineListener>();
  const samples = new Map<number, (version: string | undefined) => void>();
  let sent = 0, through = 0, generation = 0, sampleId = 0, retried = false;
  let failure: Error | undefined, closure: Promise<void> | undefined, pausedThrough: number | undefined;
  let ownedWorker: Worker | undefined;
  let replyDeadline: ReturnType<typeof setTimeout> | undefined, shutdownDeadline: ReturnType<typeof setTimeout> | undefined;
  let post: SendLogRequest | undefined;
  let stop: ((error: unknown) => void) | undefined;

  const fail = (error: Error) => {
    if (failure !== undefined) return;
    failure = error;
    clearTimeout(replyDeadline);
    stop?.(error);
    faulted.resolve();
    ready.reject(error);
    releaseSamples(samples);
    for (const entry of pending.values()) entry.reject?.(error);
    pending.clear();
    for (const waiter of waiters) waiter.failed(error);
    waiters.clear();
    input.onFault(error);
  };
  const failAfterExit = (error: Error) => { exited.resolve(); fail(error); };
  const watchReplies = (phase: "startup" | "commit") => {
    clearTimeout(replyDeadline);
    if (phase === "commit" && (pending.size === 0 || pausedThrough !== undefined && through >= pausedThrough)) return;
    const delay = REPLY_DEADLINE_MS + (phase === "startup" ? 0 : maxWaitMs);
    replyDeadline = setTimeout(() => fail(new Error(`log-writer-${phase}-timeout`)), delay);
  };
  const watchShutdown = () => {
    clearTimeout(shutdownDeadline);
    shutdownDeadline = setTimeout(() => fail(new Error("log-writer-shutdown-timeout")), REPLY_DEADLINE_MS);
  };

  function launch() {
    const epoch = ++generation;
    const worker = createLogWriterThread(input, maxWaitMs, through);
    ownedWorker = worker;
    watchReplies("startup");
    stop = observeWriterThread(worker, {
      onFault() { post = undefined; },
      onReconcile() {
        // Initial boot can reconcile slowly. A replacement still owes replies to waiting callers.
        if (epoch === 1) clearTimeout(replyDeadline);
      },
      onReady(send) {
        post = send;
        watchReplies("commit");
        for (const entry of pending.values()) {
          if (post === undefined || (pausedThrough !== undefined && entry.request.sequence > pausedThrough)) break;
          send(entry.request);
        }
        ready.resolve();
      },
      onReply(reply) {
        if (reply.kind === "state-version") {
          const settle = samples.get(reply.id);
          if (settle === undefined) throw new Error("log-writer-state-version-unrequested");
          samples.delete(reply.id);
          settle(`${epoch}:${reply.version}`);
          return;
        }
        if (reply.through <= through || reply.through > sent) throw new Error("log-writer-acknowledgment-invalid");
        const batch = matchReceipts(pending, reply.through, reply.rows);
        through = reply.through;
        retried = false;
        for (const [sequence] of batch.committed) pending.delete(sequence);
        watchReplies("commit");
        if (closure !== undefined) watchShutdown();
        settleCommit(batch, reply, timelineListeners, waiters);
      },
      onExit(code, fault, wasReady) {
        clearTimeout(replyDeadline);
        ownedWorker = undefined;
        post = undefined;
        stop = undefined;
        releaseSamples(samples);
        if (failure !== undefined || (fault === undefined && closure !== undefined && code === 0 && wasReady && through === sent)) {
          if (closure !== undefined) activeWriters.delete(statePath);
          exited.resolve();
          return;
        }
        const error = new Error("log-writer-failed", { cause: fault ?? new Error("log-writer-exited-before-drain") });
        if (retried || (closure !== undefined && through === sent)) { failAfterExit(error); return; }
        retried = true;
        try { launch(); }
        catch (restart) { failAfterExit(new Error("log-writer-failed", { cause: new AggregateError([error, restart]) })); }
      },
    });
  }
  launch();
  const enqueue = (entry: Pending) => {
    sent = entry.request.sequence;
    pending.set(sent, entry);
    if (pausedThrough !== undefined && sent > pausedThrough) return;
    if (post !== undefined && pending.size === 1) watchReplies("commit");
    post?.(entry.request);
  };
  const request = (kind: "flush" | "reconcile"): Promise<void> => {
    if (failure !== undefined) return Promise.reject(failure);
    const result = Promise.withResolvers<void>();
    enqueue({ request: { kind, sequence: sent + 1 }, settle: () => result.resolve(), reject: result.reject });
    return result.promise;
  };
  const publish = (mutation: LogMutation, acknowledged?: (error?: Error, result?: LogAppendResult) => void): void => {
    if (failure !== undefined || closure !== undefined) {
      const error = failure ?? new Error("log-writer-closing");
      if (acknowledged === undefined) throw error;
      acknowledged(error);
      return;
    }
    enqueue({ request: { kind: "append", sequence: sent + 1, mutation },
      settle(result) {
        const error = result === undefined ? undefined : logAppendError(result);
        if (acknowledged !== undefined) acknowledged(error, result);
        else if (error !== undefined) input.onFault(error);
      }, reject: acknowledged });
  };
  const writer = {
    ready: ready.promise,
    committedRevision: () => {
      if (failure !== undefined) throw failure;
      return through;
    },
    onTimelineCommitted(listener: TimelineListener): () => void {
      timelineListeners.add(listener);
      return () => { timelineListeners.delete(listener); };
    },
    waitForPending: async () => {
      await ready.promise;
      if (failure !== undefined) throw failure;
      if (through === sent) return;
      const deferred = Promise.withResolvers<void>();
      waiters.add({ through: sent, committed: deferred.resolve, failed: deferred.reject });
      await deferred.promise;
    },
    publish,
    appendDebug: (record: DebugTimelineAppend): Promise<LogAppendSuccess> => {
      const receipt = Promise.withResolvers<LogAppendSuccess>();
      publish({ kind: "append", record }, (error, result) => {
        if (result === "inserted" || result === "existing") receipt.resolve(result);
        else receipt.reject(error ?? new Error("log-writer-row-outcome-missing"));
      });
      return receipt.promise;
    },
    sampleStateVersion: (): Promise<string | undefined> => {
      if (post === undefined || closure !== undefined || failure !== undefined) return Promise.resolve(undefined);
      const result = Promise.withResolvers<string | undefined>(), id = ++sampleId;
      const timer = setTimeout(() => fail(new Error("log-writer-state-version-timeout")), REPLY_DEADLINE_MS);
      samples.set(id, version => { clearTimeout(timer); result.resolve(version); });
      post({ kind: "state-version", id });
      return result.promise;
    },
    async withPausedQueue<T>(copy: () => Promise<T>): Promise<T> {
      if (pausedThrough !== undefined || closure !== undefined || failure !== undefined) throw new Error("backup-log-boundary-unproved");
      const boundary = sent + 1;
      pausedThrough = boundary;
      try {
        await request("flush");
        const epoch = generation;
        const result = await copy();
        if (epoch !== generation || post === undefined) throw new Error("backup-log-boundary-unproved");
        return result;
      } finally {
        pausedThrough = undefined;
        if (post !== undefined && sent > boundary) watchReplies("commit");
        for (const [sequence, entry] of pending) if (sequence > boundary) post?.(entry.request);
      }
    },
    flush: () => closure ?? request("flush"),
    reconcile: () => closure === undefined ? request("reconcile") : Promise.reject(new Error("log-writer-closing")),
    reportFault: (error: unknown): void => fail(new Error("log-writer-failed", { cause: error })),
    close: (): Promise<void> => {
      closure ??= (async () => {
        watchShutdown();
        try {
          if (failure === undefined) enqueue({ request: { kind: "close", sequence: sent + 1 } });
          await Promise.race([exited.promise, faulted.promise]);
        } finally {
          clearTimeout(shutdownDeadline);
          if (ownedWorker === undefined && activeWriters.get(statePath) === writer) activeWriters.delete(statePath);
        }
        if (failure === undefined) return;
        if (ownedWorker !== undefined) await proveExit(exited.promise, ownedWorker, failure);
        throw failure;
      })();
      return closure;
    },
  };
  activeWriters.set(statePath, writer);
  return writer;
}

export type LogWriter = ReturnType<typeof startLogWriter>;
