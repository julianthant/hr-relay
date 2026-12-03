import { resolve } from "node:path";
import { Worker, type WorkerOptions } from "node:worker_threads";
import { workerBootstrapEnvironment } from "../../../models/config/secrets.js";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import { backendEntry, workerExecArgv } from "../../app/host/backend-entry.js";
import { LogWriterReplySchema, logAppendError, type LogAppendReceipt, type LogAppendResult, type LogAppendSuccess, type DebugTimelineAppend, type LogMutation, type LogWriterRequest } from "./log-mutations.js";

type Pending = {
  request: Exclude<LogWriterRequest, { kind: "state-version" }>;
  settle?(result?: LogAppendResult): void;
  reject?(error: Error): void;
};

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

export function startLogWriter(input: { statePath: string; root: string; onFault(error: Error): void; maxWaitMs?: number;
  createWorker?: (entry: URL, options: WorkerOptions) => Worker }) {
  const statePath = resolve(input.statePath);
  if (activeWriters.has(statePath)) throw new Error("log-writer-already-active");
  const ready = Promise.withResolvers<void>();
  void ready.promise.catch(() => {});
  const exited = Promise.withResolvers<void>();
  const pending = new Map<number, Pending>();
  const waiters = new Set<{ through: number; committed(): void; failed(error: Error): void }>();
  const timelineListeners = new Set<(notes: readonly TimelineEventRecord[]) => void>();
  const samples = new Map<number, (version: string | undefined) => void>();
  let sent = 0, through = 0, generation = 0, sampleId = 0, retried = false;
  let failure: Error | undefined, closure: Promise<void> | undefined, pausedThrough: number | undefined;
  let post: ((request: LogWriterRequest) => void) | undefined;
  let stop: ((error: unknown) => void) | undefined;

  const fail = (error: Error) => {
    failure = error;
    ready.reject(error);
    for (const entry of pending.values()) entry.reject?.(error);
    pending.clear();
    for (const waiter of waiters) waiter.failed(error);
    waiters.clear();
    exited.resolve();
  };
  const failAfterExit = (error: Error) => { fail(error); input.onFault(error); };

  function launch() {
    const epoch = ++generation;
    const worker = (input.createWorker ?? ((entry, options) => new Worker(entry, options)))(
      backendEntry(new URL("./log-writer-thread.js", import.meta.url)), {
        name: "relay-log-writer", execArgv: workerExecArgv(), env: workerBootstrapEnvironment(),
        workerData: { statePath: input.statePath, root: input.root, maxWaitMs: input.maxWaitMs ?? 250, through },
      });
    let fault: unknown;
    let readySeen = false;
    const recordFault = (error: unknown) => { fault ??= error; post = undefined; };
    const interrupt = (error: unknown) => { recordFault(error); void worker.terminate(); };
    const send = (request: LogWriterRequest) => {
      try { worker.postMessage(request); }
      catch (error) { interrupt(error); }
    };
    stop = interrupt;
    worker.on("error", recordFault);
    worker.on("messageerror", interrupt);
    worker.on("exit", code => {
      post = undefined;
      stop = undefined;
      for (const settle of samples.values()) settle(undefined);
      samples.clear();
      if (failure !== undefined) { fail(failure); return; }
      if (fault === undefined && closure !== undefined && code === 0 && readySeen && through === sent) {
        exited.resolve();
        return;
      }
      const error = new Error("log-writer-failed", { cause: fault ?? new Error("log-writer-exited-before-drain") });
      if (retried || (closure !== undefined && through === sent)) { failAfterExit(error); return; }
      retried = true;
      try { launch(); }
      catch (restart) { failAfterExit(new Error("log-writer-failed", { cause: new AggregateError([error, restart]) })); }
    });
    worker.on("message", (raw: unknown) => {
      if (fault !== undefined) return;
      try {
        const reply = LogWriterReplySchema.parse(raw);
        if (reply.kind === "ready") {
          if (readySeen) throw new Error("log-writer-duplicate-ready");
          readySeen = true;
          post = send;
          for (const entry of pending.values()) {
            if (fault !== undefined || (pausedThrough !== undefined && entry.request.sequence > pausedThrough)) break;
            send(entry.request);
          }
          ready.resolve();
          return;
        }
        if (!readySeen) throw new Error("log-writer-reply-before-ready");
        if (reply.kind === "state-version") {
          const settle = samples.get(reply.id);
          if (settle === undefined) throw new Error("log-writer-state-version-unrequested");
          samples.delete(reply.id);
          settle(`${epoch}:${reply.version}`);
          return;
        }
        if (reply.through <= through || reply.through > sent) throw new Error("log-writer-acknowledgment-invalid");
        const { committed, results } = matchReceipts(pending, reply.through, reply.rows);
        through = reply.through;
        retried = false;
        for (const [sequence] of committed) pending.delete(sequence);
        for (const [sequence, entry] of committed) entry.settle?.(results.get(sequence)?.result);
        if (timelineListeners.size > 0 && committed.some(updatesTimeline)) {
          for (const listener of timelineListeners) queueMicrotask(() => listener(reply.notes));
        }
        for (const waiter of waiters) {
          if (waiter.through > through) continue;
          waiters.delete(waiter);
          waiter.committed();
        }
      } catch (error) {
        interrupt(error);
      }
    });
  }
  launch();

  const enqueue = (entry: Pending) => {
    sent = entry.request.sequence;
    pending.set(sent, entry);
    if (pausedThrough === undefined || sent <= pausedThrough) post?.(entry.request);
  };
  const request = (kind: "flush" | "reconcile" | "close"): Promise<void> => {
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
    onTimelineCommitted(listener: (notes: readonly TimelineEventRecord[]) => void): () => void {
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
      samples.set(id, result.resolve);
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
        for (const [sequence, entry] of pending) if (sequence > boundary) post?.(entry.request);
      }
    },
    flush: () => closure ?? request("flush"),
    reconcile: () => closure === undefined ? request("reconcile") : Promise.reject(new Error("log-writer-closing")),
    reportFault: (error: unknown): void => {
      if (failure !== undefined) return;
      failure = new Error("log-writer-failed", { cause: error });
      input.onFault(failure);
      if (stop === undefined) fail(failure);
      else stop(failure);
    },
    close: (): Promise<void> => {
      closure ??= (async () => {
        try { await request("close"); }
        finally { await exited.promise; activeWriters.delete(statePath); }
        if (failure !== undefined) throw failure;
      })();
      return closure;
    },
  };
  activeWriters.set(statePath, writer);
  return writer;
}

export type LogWriter = ReturnType<typeof startLogWriter>;
