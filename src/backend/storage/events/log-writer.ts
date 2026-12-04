import { Worker, type WorkerOptions } from "node:worker_threads";
import { z } from "zod";
import { workerBootstrapEnvironment } from "../../../models/config/secrets.js";
import { TimelineDiagnosticBudgetError } from "../../../models/events/timeline.js";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import { backendEntry, workerExecArgv } from "../../app/host/backend-entry.js";
import { retainAuthoritySourceClosure } from "../source-closure.js";
import { LogWriterReplySchema, type DebugAppendResult, type DebugTimelineAppend, type LogMutation, type LogWriterRequest } from "./log-mutations.js";

const REPLY_DEADLINE_MS = 30_000;
const EXIT_PROOF_MS = 5_000;
const ThreadReplySchema = LogWriterReplySchema.or(z.strictObject({ kind: z.literal("reconciling") }));

type Pending = {
  request: Exclude<LogWriterRequest, { kind: "state-version" }>;
  debug?: DebugTimelineAppend;
  settle?(result?: DebugAppendResult): void;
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

function acknowledgedBatch(pending: ReadonlyMap<number, Pending>, reply: CommitReply) {
  const committed: [number, Pending][] = [];
  for (const entry of pending) {
    if (entry[0] > reply.through) break;
    committed.push(entry);
  }
  const results = new Map(reply.debug.map(result => [result.sequence, result]));
  if (results.size !== reply.debug.length || committed.filter(([, entry]) => entry.debug !== undefined).length !== results.size
    || committed.some(([sequence, entry]) => entry.debug?.eventId !== results.get(sequence)?.eventId)) {
    throw new Error("log-writer-debug-acknowledgment-invalid");
  }
  return { committed, results };
}

async function proveExit(exited: Promise<void>, worker: Worker, failure: Error): Promise<void> {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    deadline.reject(retainAuthoritySourceClosure([failure], { nativeResource: worker }));
  }, EXIT_PROOF_MS);
  try { await Promise.race([exited, deadline.promise]); }
  finally { clearTimeout(timer); }
}

function settleCommit({ committed, results }: ReturnType<typeof acknowledgedBatch>, reply: CommitReply,
  listeners: ReadonlySet<TimelineListener>, waiters: Set<CommitWaiter>): void {
  for (const [sequence, entry] of committed) entry.settle?.(results.get(sequence)?.result);
  if (listeners.size > 0 && committed.some(([, { request }]) => {
    if (request.kind !== "append") return request.kind === "reconcile";
    const { mutation } = request;
    return mutation.kind === "purge-runs" || (mutation.kind === "remove" && mutation.table === "timeline_events")
      || (mutation.kind === "append" && mutation.row.payload.kind !== "debug");
  })) {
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

export function startLogWriter(input: LogWriterOptions) {
  const maxWaitMs = input.maxWaitMs ?? 250;
  const ready = Promise.withResolvers<void>();
  void ready.promise.catch(() => {});
  const exited = Promise.withResolvers<void>();
  const faulted = Promise.withResolvers<void>();
  const pending = new Map<number, Pending>();
  const waiters = new Set<CommitWaiter>();
  const timelineListeners = new Set<TimelineListener>();
  const samples = new Map<number, (version: string | undefined) => void>();
  let sent = 0, through = 0, generation = 0, sampleId = 0, retried = false;
  let failure: Error | undefined, closure: Promise<void> | undefined;
  let ownedWorker: Worker | undefined;
  let replyDeadline: ReturnType<typeof setTimeout> | undefined, shutdownDeadline: ReturnType<typeof setTimeout> | undefined;
  let post: ((request: LogWriterRequest) => void) | undefined;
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
    if (phase === "commit" && pending.size === 0) return;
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
    let fault: unknown;
    let phase: "starting" | "reconciling" | "ready" = "starting";
    watchReplies("startup");
    const recordFault = (error: unknown) => { fault ??= error; post = undefined; };
    const interrupt = (error: unknown) => {
      recordFault(error);
      if (stop === undefined) return;
      stop = undefined;
      void worker.terminate().catch(() => {}); // Only the exit event proves closure.
    };
    const send = (request: LogWriterRequest) => {
      try { worker.postMessage(request); }
      catch (error) { interrupt(error); }
    };
    stop = interrupt;
    worker.on("error", recordFault);
    worker.on("messageerror", interrupt);
    worker.on("exit", code => {
      clearTimeout(replyDeadline);
      ownedWorker = undefined;
      post = undefined;
      stop = undefined;
      releaseSamples(samples);
      if (failure !== undefined || (fault === undefined && closure !== undefined && code === 0 && phase === "ready" && through === sent)) {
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
        const reply = ThreadReplySchema.parse(raw);
        if (reply.kind === "reconciling") {
          if (phase !== "starting") throw new Error("log-writer-unexpected-reconciling");
          phase = "reconciling";
          // Initial boot can reconcile slowly. A replacement still owes replies to existing callers.
          if (epoch === 1) clearTimeout(replyDeadline);
          return;
        }
        if (reply.kind === "ready") {
          if (phase === "ready") throw new Error("log-writer-duplicate-ready");
          phase = "ready";
          post = send;
          watchReplies("commit");
          for (const entry of pending.values()) {
            if (fault !== undefined) break;
            send(entry.request);
          }
          ready.resolve();
          return;
        }
        if (phase !== "ready") throw new Error("log-writer-reply-before-ready");
        if (reply.kind === "state-version") {
          const settle = samples.get(reply.id);
          if (settle === undefined) throw new Error("log-writer-state-version-unrequested");
          samples.delete(reply.id);
          settle(`${epoch}:${reply.version}`);
          return;
        }
        if (reply.through <= through || reply.through > sent) throw new Error("log-writer-acknowledgment-invalid");
        const batch = acknowledgedBatch(pending, reply);
        through = reply.through;
        retried = false;
        for (const [sequence] of batch.committed) pending.delete(sequence);
        watchReplies("commit");
        if (closure !== undefined) watchShutdown();
        settleCommit(batch, reply, timelineListeners, waiters);
      } catch (error) {
        interrupt(error);
      }
    });
  }
  launch();

  const enqueue = (entry: Pending) => {
    sent = entry.request.sequence;
    pending.set(sent, entry);
    if (post !== undefined && pending.size === 1) watchReplies("commit");
    post?.(entry.request);
  };
  const request = (kind: "flush" | "reconcile"): Promise<void> => {
    if (failure !== undefined) return Promise.reject(failure);
    const result = Promise.withResolvers<void>();
    enqueue({ request: { kind, sequence: sent + 1 }, settle: () => result.resolve(), reject: result.reject });
    return result.promise;
  };
  return {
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
    publish: (mutation: LogMutation, acknowledged?: (error?: Error) => void): void => {
      if (failure !== undefined || closure !== undefined) {
        acknowledged?.(failure ?? new Error("log-writer-closing"));
        return;
      }
      enqueue({ request: { kind: "append", sequence: sent + 1, mutation },
        settle: () => acknowledged?.(), reject: acknowledged });
    },
    appendDebug: (record: DebugTimelineAppend): Promise<"inserted" | "existing"> => {
      if (failure !== undefined || closure !== undefined) return Promise.reject(failure ?? new Error("log-writer-closing"));
      const receipt = Promise.withResolvers<"inserted" | "existing">();
      enqueue({ request: { kind: "append", sequence: sent + 1, mutation: { kind: "append-debug", record } }, debug: record,
        settle(result) {
          if (result === "inserted" || result === "existing") receipt.resolve(result);
          else receipt.reject(result === "budget-full" ? new TimelineDiagnosticBudgetError() : new Error(result));
        }, reject: receipt.reject });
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
    flush: () => closure ?? request("flush"),
    reconcile: () => closure === undefined ? request("reconcile") : Promise.reject(new Error("log-writer-closing")),
    reportFault: (error: unknown): void => fail(new Error("log-writer-failed", { cause: error })),
    close: (): Promise<void> => {
      closure ??= (async () => {
        watchShutdown();
        try {
          if (failure === undefined) enqueue({ request: { kind: "close", sequence: sent + 1 } });
          await Promise.race([exited.promise, faulted.promise]);
        } finally { clearTimeout(shutdownDeadline); }
        if (failure === undefined) return;
        if (ownedWorker !== undefined) await proveExit(exited.promise, ownedWorker, failure);
        throw failure;
      })();
      return closure;
    },
  };
}

export type LogWriter = ReturnType<typeof startLogWriter>;
