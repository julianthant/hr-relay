import { resolve } from "node:path";
import type { Worker } from "node:worker_threads";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import { type LogWriterReplySchema, logAppendError, type LogAppendReceipt, type LogAppendResult,
  type LogAppendSuccess, type DebugTimelineAppend, type LogMutation, type LogWriterRequest } from "./log-mutations.js";
import { waitForLogCommit, waitForRunLogCommit, type CommitWaiter } from "./log-writer-commit-wait.js";
import { createLogWriterThread, observeWriterThread, proveExit, type LogWriterOptions, type SendLogRequest, type ActiveThreadReply } from "./log-writer-worker.js";

const REPLY_DEADLINE_MS = 30_000;

type Pending = {
  request: Exclude<LogWriterRequest, { kind: "state-version" }>;
  settle?(result?: LogAppendResult): void;
  reject?(error: Error): void;
};
type CommitReply = Extract<ReturnType<typeof LogWriterReplySchema.parse>, { kind: "committed" }>;
type TimelineListener = (notes: readonly TimelineEventRecord[]) => void;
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

function settleCommit({ committed, results }: ReturnType<typeof matchReceipts>, reply: CommitReply,
  listeners: ReadonlySet<TimelineListener>, waiters: Set<CommitWaiter>): void {
  for (const [sequence, entry] of committed) entry.settle?.(results.get(sequence)?.result);
  if (listeners.size > 0 && committed.some(updatesTimeline)) {
    for (const listener of listeners) queueMicrotask(() => listener(reply.notes));
  }
  for (const waiter of waiters) {
    if (waiter.through <= reply.through) waiter.committed();
  }
}

function releaseSamples(samples: Map<number, (version: string | undefined) => void>): void {
  for (const settle of samples.values()) settle(undefined);
  samples.clear();
}

function writerDeadline(delay: number, expire: () => void) {
  let turn: ReturnType<typeof setImmediate> | undefined;
  const timer = setTimeout(() => { turn = setImmediate(expire); }, delay);
  return () => {
    clearTimeout(timer);
    clearImmediate(turn);
  };
}

function writerState(input: LogWriterOptions, maxWaitMs: number, statePath: string) {
  const ready = Promise.withResolvers<void>();
  void ready.promise.catch(() => {});
  const exited = Promise.withResolvers<void>(), faulted = Promise.withResolvers<void>();
  const pending = new Map<number, Pending>(), waiters = new Set<CommitWaiter>();
  const timelineListeners = new Set<TimelineListener>(), samples = new Map<number, (version: string | undefined) => void>();
  return { input, maxWaitMs, statePath, ready, exited, faulted, pending, waiters, timelineListeners, samples,
    sent: 0, through: 0, generation: 0, sampleId: 0, retried: false };
}

type State = ReturnType<typeof writerState> & {
  failure?: Error; closure?: Promise<void>; pausedThrough?: number | undefined; ownedWorker?: Worker | undefined;
  cancelReplyDeadline?: () => void; cancelShutdownDeadline?: () => void;
  post?: SendLogRequest | undefined; stop?: ((error: unknown) => void) | undefined;
};

function writerDeadlines(state: State) {
  const { input, maxWaitMs, ready, faulted, pending, samples, waiters, exited } = state;
  const fail = (error: Error) => {
    if (state.failure !== undefined) return;
    state.failure = error;
    state.cancelReplyDeadline?.();
    state.stop?.(error);
    faulted.resolve();
    ready.reject(error);
    releaseSamples(samples);
    for (const entry of pending.values()) entry.reject?.(error);
    pending.clear();
    for (const waiter of waiters) waiter.failed(error);
    input.onFault(error);
  };
  const failAfterExit = (error: Error) => { exited.resolve(); fail(error); };
  const watchReplies = (phase: "startup" | "commit") => {
    state.cancelReplyDeadline?.();
    if (phase === "commit" && (pending.size === 0 || state.pausedThrough !== undefined && state.through >= state.pausedThrough)) return;
    const delay = REPLY_DEADLINE_MS + (phase === "startup" ? 0 : maxWaitMs);
    state.cancelReplyDeadline = writerDeadline(delay, () => fail(new Error(`log-writer-${phase}-timeout`)));
  };
  const watchShutdown = () => {
    state.cancelShutdownDeadline?.();
    state.cancelShutdownDeadline = writerDeadline(REPLY_DEADLINE_MS, () => fail(new Error("log-writer-shutdown-timeout")));
  };
  return { fail, failAfterExit, watchReplies, watchShutdown };
}

type Deadlines = ReturnType<typeof writerDeadlines>;
function acknowledge(state: State, deadlines: Deadlines, epoch: number, reply: ActiveThreadReply) {
  const { pending, samples, timelineListeners, waiters } = state, { watchReplies, watchShutdown } = deadlines;
  if (reply.kind === "state-version") {
    const settle = samples.get(reply.id);
    if (settle === undefined) throw new Error("log-writer-state-version-unrequested");
    samples.delete(reply.id);
    settle(`${epoch}:${reply.version}`);
    return;
  }
  if (reply.through <= state.through || reply.through > state.sent) throw new Error("log-writer-acknowledgment-invalid");
  const batch = matchReceipts(pending, reply.through, reply.rows);
  state.through = reply.through;
  state.retried = false;
  for (const [sequence] of batch.committed) pending.delete(sequence);
  watchReplies("commit");
  if (state.closure !== undefined) watchShutdown();
  settleCommit(batch, reply, timelineListeners, waiters);
}

function startThread(state: State, deadlines: Deadlines): void {
  const { input, maxWaitMs, pending, ready, samples, statePath, exited } = state;
  const { watchReplies, failAfterExit } = deadlines;
  function launch() {
    const epoch = ++state.generation;
    const worker = createLogWriterThread(input, maxWaitMs, state.through);
    state.ownedWorker = worker;
    watchReplies("startup");
    state.stop = observeWriterThread(worker, {
      onFault() { state.post = undefined; },
      onReconcile() { if (epoch === 1) state.cancelReplyDeadline?.(); },
      onReady(send) {
        state.post = send;
        watchReplies("commit");
        for (const entry of pending.values()) {
          if (state.post === undefined || (state.pausedThrough !== undefined && entry.request.sequence > state.pausedThrough)) break;
          send(entry.request);
        }
        ready.resolve();
      },
      onReply(reply) { acknowledge(state, deadlines, epoch, reply); },
      onExit(code, fault, wasReady) {
        state.cancelReplyDeadline?.();
        state.ownedWorker = undefined;
        state.post = undefined;
        state.stop = undefined;
        releaseSamples(samples);
        if (state.failure !== undefined || (fault === undefined && state.closure !== undefined && code === 0 && wasReady && state.through === state.sent)) {
          if (state.closure !== undefined) activeWriters.delete(statePath);
          exited.resolve();
          return;
        }
        const error = new Error("log-writer-failed", { cause: fault ?? new Error("log-writer-exited-before-drain") });
        if (state.retried || (state.closure !== undefined && state.through === state.sent)) return failAfterExit(error);
        state.retried = true;
        try { launch(); }
        catch (restart) { failAfterExit(new Error("log-writer-failed", { cause: new AggregateError([error, restart]) })); }
      },
    });
  }
  launch();
}

function writerQueue(state: State, { watchReplies }: Deadlines) {
  const { pending, input } = state;
  const enqueue = (entry: Pending) => {
    state.sent = entry.request.sequence;
    pending.set(state.sent, entry);
    if (state.pausedThrough !== undefined && state.sent > state.pausedThrough) return;
    if (state.post !== undefined && pending.size === 1) watchReplies("commit");
    state.post?.(entry.request);
  };
  const request = (kind: "flush" | "reconcile"): Promise<void> => {
    if (state.failure !== undefined) return Promise.reject(state.failure);
    const result = Promise.withResolvers<void>();
    enqueue({ request: { kind, sequence: state.sent + 1 }, settle: () => result.resolve(), reject: result.reject });
    return result.promise;
  };
  const publish = (mutation: LogMutation, acknowledged?: (error?: Error, result?: LogAppendResult) => void): void => {
    if (state.failure !== undefined || state.closure !== undefined) {
      const error = state.failure ?? new Error("log-writer-closing");
      if (acknowledged === undefined) throw error;
      acknowledged(error);
      return;
    }
    enqueue({ request: { kind: "append", sequence: state.sent + 1, mutation },
      settle(result) {
        const error = result === undefined ? undefined : logAppendError(result);
        if (acknowledged !== undefined) acknowledged(error, result);
        else if (error !== undefined) input.onFault(error);
      }, reject: acknowledged });
  };
  return { enqueue, request, publish };
}

type Queue = ReturnType<typeof writerQueue>;
function writerReads(state: State, { enqueue, publish }: Queue, { fail }: Deadlines) {
  const { ready, timelineListeners, pending, waiters, samples } = state;
  return {
    ready: ready.promise,
    committedRevision: () => {
      if (state.failure !== undefined) throw state.failure;
      return state.through;
    },
    onTimelineCommitted(listener: TimelineListener): () => void {
      timelineListeners.add(listener);
      return () => { timelineListeners.delete(listener); };
    },
    waitForPending: async () => {
      await ready.promise;
      if (state.failure !== undefined) throw state.failure;
      if (state.through !== state.sent) await waitForLogCommit(waiters, state.sent);
    },
    waitForRunLogs: async (runIds: readonly string[], signal?: AbortSignal) => {
      if (state.failure !== undefined) throw state.failure;
      await waitForRunLogCommit({ pending, waiters, flush: () => enqueue({ request: { kind: "flush", sequence: state.sent + 1 } }) }, runIds, signal);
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
      if (state.post === undefined || state.closure !== undefined || state.failure !== undefined) return Promise.resolve(undefined);
      const result = Promise.withResolvers<string | undefined>(), id = ++state.sampleId;
      const cancel = writerDeadline(REPLY_DEADLINE_MS, () => fail(new Error("log-writer-state-version-timeout")));
      samples.set(id, version => { cancel(); result.resolve(version); });
      state.post({ kind: "state-version", id });
      return result.promise;
    },
  };
}

export function startLogWriter(input: LogWriterOptions): LogWriter {
  const maxWaitMs = input.maxWaitMs ?? 250, statePath = resolve(input.statePath);
  if (activeWriters.has(statePath)) throw new Error("log-writer-already-active");
  const writer = createWriter(writerState(input, maxWaitMs, statePath));
  activeWriters.set(statePath, writer);
  return writer;
}

function createWriter(state: State) {
  const deadlines = writerDeadlines(state), { watchShutdown, watchReplies, fail } = deadlines;
  const { pending, statePath, faulted, exited } = state;
  startThread(state, deadlines);
  const queue = writerQueue(state, deadlines), { enqueue, request } = queue;
  const writer = {
    ...writerReads(state, queue, deadlines),
    async withPausedQueue<T>(copy: () => Promise<T>): Promise<T> {
      if (state.pausedThrough !== undefined || state.closure !== undefined || state.failure !== undefined) throw new Error("backup-log-boundary-unproved");
      const boundary = state.sent + 1;
      state.pausedThrough = boundary;
      try {
        await request("flush");
        const epoch = state.generation;
        const result = await copy();
        if (epoch !== state.generation || state.post === undefined) throw new Error("backup-log-boundary-unproved");
        return result;
      } finally {
        state.pausedThrough = undefined;
        if (state.post !== undefined && state.sent > boundary) watchReplies("commit");
        for (const [sequence, entry] of pending) if (sequence > boundary) state.post?.(entry.request);
      }
    },
    flush: () => state.closure ?? request("flush"),
    reconcile: () => state.closure === undefined ? request("reconcile") : Promise.reject(new Error("log-writer-closing")),
    reportFault: (error: unknown): void => fail(new Error("log-writer-failed", { cause: error })),
    close: (): Promise<void> => {
      state.closure ??= (async () => {
        watchShutdown();
        try {
          if (state.failure === undefined) enqueue({ request: { kind: "close", sequence: state.sent + 1 } });
          await Promise.race([exited.promise, faulted.promise]);
        } finally {
          state.cancelShutdownDeadline?.();
          if (state.ownedWorker === undefined && activeWriters.get(statePath) === writer) activeWriters.delete(statePath);
        }
        if (state.failure === undefined) return;
        if (state.ownedWorker !== undefined) await proveExit(exited.promise, state.ownedWorker, state.failure);
        throw state.failure;
      })();
      return state.closure;
    },
  };
  return writer;
}

export type LogWriter = ReturnType<typeof createWriter>;
