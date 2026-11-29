import { Worker, type WorkerOptions } from "node:worker_threads";
import { workerBootstrapEnvironment } from "../../../models/config/secrets.js";
import { TimelineDiagnosticBudgetError } from "../../../models/events/timeline.js";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import { backendEntry, workerExecArgv } from "../../app/host/backend-entry.js";
import { LogWriterReplySchema, type DebugAppendResult, type DebugTimelineAppend, type LogMutation, type LogWriterRequest } from "./log-mutations.js";

type Pending = {
  request: Exclude<LogWriterRequest, { kind: "state-version" }>;
  debug?: DebugTimelineAppend;
  settle?(result?: DebugAppendResult): void;
  reject?(error: Error): void;
};

export function startLogWriter(input: { statePath: string; root: string; onFault(error: Error): void; maxWaitMs?: number;
  createWorker?: (entry: URL, options: WorkerOptions) => Worker }) {
  const ready = Promise.withResolvers<void>();
  void ready.promise.catch(() => {});
  const exited = Promise.withResolvers<void>();
  const pending = new Map<number, Pending>();
  const waiters = new Set<{ through: number; committed(): void; failed(error: Error): void }>();
  const timelineListeners = new Set<(notes: readonly TimelineEventRecord[]) => void>();
  const samples = new Map<number, (version: string | undefined) => void>();
  let sent = 0, through = 0, generation = 0, sampleId = 0, retried = false;
  let failure: Error | undefined, closure: Promise<void> | undefined;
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
        through = reply.through;
        retried = false;
        for (const [sequence] of committed) pending.delete(sequence);
        for (const [sequence, entry] of committed) entry.settle?.(results.get(sequence)?.result);
        if (timelineListeners.size > 0 && committed.some(([, { request }]) => {
          if (request.kind !== "append") return request.kind === "reconcile";
          const { mutation } = request;
          return mutation.kind === "purge-runs" || (mutation.kind === "remove" && mutation.table === "timeline_events")
            || (mutation.kind === "append" && mutation.row.payload.kind !== "debug");
        })) {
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
    post?.(entry.request);
  };
  const request = (kind: "flush" | "reconcile" | "close"): Promise<void> => {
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
      samples.set(id, result.resolve);
      post({ kind: "state-version", id });
      return result.promise;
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
        finally { await exited.promise; }
        if (failure !== undefined) throw failure;
      })();
      return closure;
    },
  };
}

export type LogWriter = ReturnType<typeof startLogWriter>;
