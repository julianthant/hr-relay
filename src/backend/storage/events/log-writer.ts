import { Worker, type WorkerOptions } from "node:worker_threads";
import { workerBootstrapEnvironment } from "../../../models/config/secrets.js";
import { TimelineDiagnosticBudgetError } from "../../../models/events/timeline.js";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import { backendEntry, workerExecArgv } from "../../app/host/backend-entry.js";
import { retainAuthoritySourceClosure } from "../source-closure.js";
import { LogWriterReplySchema, type DebugAppendResult, type DebugTimelineAppend, type LogMutation, type LogWriterRequest } from "./log-mutations.js";

const REPLY_DEADLINE_MS = 30_000;
const EXIT_PROOF_MS = 5_000;

type Pending = {
  request: Exclude<LogWriterRequest, { kind: "state-version" }>;
  debug?: DebugTimelineAppend;
  settle?(result?: DebugAppendResult): void;
  reject?(error: Error): void;
};
type CommitReply = Extract<ReturnType<typeof LogWriterReplySchema.parse>, { kind: "committed" }>;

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

function notifyTimeline(listeners: ReadonlySet<(notes: readonly TimelineEventRecord[]) => void>,
  committed: readonly [number, Pending][], notes: readonly TimelineEventRecord[]): void {
  if (listeners.size === 0 || !committed.some(([, { request }]) => {
    if (request.kind !== "append") return request.kind === "reconcile";
    const { mutation } = request;
    return mutation.kind === "purge-runs" || (mutation.kind === "remove" && mutation.table === "timeline_events")
      || (mutation.kind === "append" && mutation.row.payload.kind !== "debug");
  })) return;
  for (const listener of listeners) queueMicrotask(() => listener(notes));
}

export function startLogWriter(input: { statePath: string; root: string; onFault(error: Error): void; maxWaitMs?: number;
  createWorker?: (entry: URL, options: WorkerOptions) => Worker }) {
  const maxWaitMs = input.maxWaitMs ?? 250;
  const ready = Promise.withResolvers<void>();
  void ready.promise.catch(() => {});
  const exited = Promise.withResolvers<void>();
  const faulted = Promise.withResolvers<void>();
  const pending = new Map<number, Pending>();
  const waiters = new Set<{ through: number; committed(): void; failed(error: Error): void }>();
  const timelineListeners = new Set<(notes: readonly TimelineEventRecord[]) => void>();
  const samples = new Map<number, (version: string | undefined) => void>();
  let sent = 0, through = 0, generation = 0, sampleId = 0, retried = false;
  let failure: Error | undefined, closure: Promise<void> | undefined;
  let ownedWorker: Worker | undefined, replyDeadline: ReturnType<typeof setTimeout> | undefined;
  let post: ((request: LogWriterRequest) => void) | undefined;
  let stop: ((error: unknown) => void) | undefined;

  const fail = (error: Error) => {
    if (failure !== undefined) return;
    failure = error;
    clearTimeout(replyDeadline);
    stop?.(error);
    faulted.resolve();
    ready.reject(error);
    for (const settle of samples.values()) settle(undefined);
    samples.clear();
    for (const entry of pending.values()) entry.reject?.(error);
    pending.clear();
    for (const waiter of waiters) waiter.failed(error);
    waiters.clear();
    input.onFault(error);
  };
  const failAfterExit = (error: Error) => { exited.resolve(); fail(error); };
  const watchCommits = () => {
    clearTimeout(replyDeadline);
    if (pending.size > 0) replyDeadline = setTimeout(() => fail(new Error("log-writer-commit-timeout")), maxWaitMs + REPLY_DEADLINE_MS);
  };

  function launch() {
    const epoch = ++generation;
    const worker = (input.createWorker ?? ((entry, options) => new Worker(entry, options)))(
      backendEntry(new URL("./log-writer-thread.js", import.meta.url)), {
        name: "relay-log-writer", execArgv: workerExecArgv(), env: workerBootstrapEnvironment(),
        workerData: { statePath: input.statePath, root: input.root, maxWaitMs, through },
      });
    ownedWorker = worker;
    replyDeadline = setTimeout(() => fail(new Error("log-writer-startup-timeout")), REPLY_DEADLINE_MS);
    let fault: unknown;
    let readySeen = false;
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
      for (const settle of samples.values()) settle(undefined);
      samples.clear();
      if (failure !== undefined) { exited.resolve(); return; }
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
          watchCommits();
          for (const entry of pending.values()) {
            if (fault !== undefined) break;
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
        const { committed, results } = acknowledgedBatch(pending, reply);
        through = reply.through;
        retried = false;
        for (const [sequence] of committed) pending.delete(sequence);
        watchCommits();
        for (const [sequence, entry] of committed) entry.settle?.(results.get(sequence)?.result);
        notifyTimeline(timelineListeners, committed, reply.notes);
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
    if (post !== undefined && pending.size === 1) watchCommits();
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
        const timer = setTimeout(() => fail(new Error("log-writer-shutdown-timeout")), REPLY_DEADLINE_MS);
        try {
          if (failure === undefined) enqueue({ request: { kind: "close", sequence: sent + 1 } });
          await Promise.race([exited.promise, faulted.promise]);
        } finally { clearTimeout(timer); }
        if (failure === undefined) return;
        if (ownedWorker !== undefined) await proveExit(exited.promise, ownedWorker, failure);
        throw failure;
      })();
      return closure;
    },
  };
}

export type LogWriter = ReturnType<typeof startLogWriter>;
