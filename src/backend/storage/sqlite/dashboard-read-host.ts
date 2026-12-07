import { watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import { Worker } from "node:worker_threads";
import type { z } from "zod";
import { workerBootstrapEnvironment } from "../../../models/config/secrets.js";
import { systemClock, type Clock } from "../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { withOperationProof } from "../configuration/credential-safe-file.js";
import { fileStatus, sameDirectory } from "../file-identity.js";
import { AuthoritySnapshotChangedError } from "./authority-errors.js";
import type { AuthorityDatabase } from "./authority-database.js";
import { backendEntry, workerExecArgv } from "../../app/host/backend-entry.js";
import { definitions, GATE_FLAG, GATE_LENGTH, laneIndex, readingAt, ReplySchema, type CheckpointRowSchema, type CheckpointSpanSchema,
  type LaneReadDefinition, type LaneReadMessage, type LaneReply, type LaneRequest, type ReadPosition } from "./dashboard-read-protocol.js";
import { prepareReadLaneStart, readLaneSourceIdentity, type ReadLaneName, type ReadLaneStart } from "./read-lane-admission.js";

export { defineLaneRead } from "./dashboard-read-protocol.js";
export type { LaneReadContext, LaneReadDefinition, LaneWarmContext, ReadPosition } from "./dashboard-read-protocol.js";

const LANE_RESTART_LIMIT = 3;
const LANE_CLOSE_GRACE_MS = 2_000;
const LANE_EXIT_PROOF_MS = 5_000;
export const WAL_CHECKPOINT_DEFAULTS: Readonly<{ thresholdBytes: number; minRetryMs: number; maxRetryMs: number }> = Object.freeze({ thresholdBytes: 4 * 1024 * 1024, minRetryMs: 250, maxRetryMs: 2_000 });

export class ReadSupersededError extends Error {
  readonly code = "READ_SUPERSEDED";
  constructor() { super("read-superseded"); this.name = "ReadSupersededError"; }
}
export class ReadLaneStartError extends Error {
  constructor(cause: unknown, readonly exited: Promise<void>) {
    super(cause instanceof Error ? cause.message : "read-lane-start-failed", { cause });
    this.name = "ReadLaneStartError";
  }
}

export class ReadLaneRestartedError extends Error {
  readonly code = "READ_LANE_RESTARTED";
  constructor(cause?: unknown) { super("read-lane-restarted", { cause }); this.name = "ReadLaneRestartedError"; }
}
export class ReadLaneClosedError extends Error {
  readonly code = "read-lane-closed";
  constructor() { super("read-lane-closed"); this.name = "ReadLaneClosedError"; }
}
export class ReadLaneReadError extends Error {
  constructor(message: string) { super(message); this.name = "ReadLaneReadError"; }
}


export interface DashboardReadReply {
  readonly body: string;
  readonly position: ReadPosition;
  readonly cached: boolean;
  readonly beginSeq: number;
}

export interface DashboardReadOptions {
  readonly slot?: Readonly<{ subscriberId: string; slot: string }>;
  readonly processFacts?: Readonly<{ revision: number; facts: unknown }>;
  readonly signal?: AbortSignal;
  readonly initialSnapshot?: true;
}

export interface WalCheckpointAttempt {
  readonly atMs: number;
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
  readonly walBytesAfter: number;
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
}

export interface DashboardReadLanes {
  readonly ready: Promise<void>;
  read<Args>(definition: LaneReadDefinition<Args, unknown>, args: Args, options?: DashboardReadOptions): Promise<DashboardReadReply>;
  status(): Readonly<{ walPeakBytes: number; checkpoints: readonly WalCheckpointAttempt[]; restarts: number; retryPending: boolean; bootMs: readonly number[] }>;
  close(onForcedExit?: (error: Error) => void): Promise<void>;
}

async function exitsWithin(exit: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  const deadline = Promise.withResolvers<false>();
  const timer = setTimeout(() => deadline.resolve(false), timeoutMs);
  try { return await Promise.race([exit.then(() => true), deadline.promise]); }
  finally { clearTimeout(timer); }
}

interface LaneReadRequest {
  readonly id: number;
  readonly dispatchSeq: number;
  readonly lane: Lane;
  readonly key: string;
  readonly definition: LaneReadDefinition<unknown, unknown>;
  readonly priority: LaneReadMessage["priority"];
  readonly args: unknown;
  readonly processRevision: number | null;
  readonly processFacts: unknown;
  readonly slot: string | undefined;
  readonly settle: PromiseWithResolvers<DashboardReadReply>;
  readonly release: () => void;
  waiting: boolean;
  postedSeq: number | undefined;
}

interface Lane {
  readonly name: ReadLaneName;
  readonly index: number;
  readonly initialReady: PromiseWithResolvers<void>;
  worker: Worker | undefined;
  ready: boolean;
  readonly held: LaneReadRequest[];
  readonly sent: Map<number, LaneReadRequest>;
  checkpoint: number | undefined;
  consecutiveFailures: number;
  failure: Error | undefined;
  exited: Promise<void>;
}

export function createDashboardReadHost(input: Readonly<{ admission: RuntimeAdmission; database: AuthorityDatabase; clock: Clock;
  lanes?: readonly ReadLaneName[]; checkpoint?: Partial<typeof WAL_CHECKPOINT_DEFAULTS>;
  entry?: URL;
  start?: "staggered" | "parallel" }>): DashboardReadLanes {
  const owner = requireRuntimeAdmission(input.admission);
  const { database, clock } = input;
  const policy = { ...WAL_CHECKPOINT_DEFAULTS, ...input.checkpoint };
  const entry = input.entry ?? backendEntry(new URL("./dashboard-read-lane.js", import.meta.url));
  const names = [...new Set<ReadLaneName>(input.lanes ?? ["navigation"])];
  const starts = new Map(names.map(name => [name, prepareReadLaneStart(owner, database, name)] as const));
  const navigationStart = starts.get("navigation");
  if (navigationStart === undefined) throw new Error("read-lane-navigation-required");
  const walPath = `${navigationStart.path}-wal`;
  const walName = basename(walPath);
  const gate = new Int32Array(new SharedArrayBuffer(GATE_LENGTH * Int32Array.BYTES_PER_ELEMENT));
  const slots = new Map<string, LaneReadRequest>();
  const lanes = new Map<ReadLaneName, Lane>();
  const checkpoints: WalCheckpointAttempt[] = [];
  let dispatchSeq = 0, messageId = 0, restarts = 0, walPeakBytes = 0;
  const bootMs: number[] = [];
  let closing = false, checkpointing = false;
  let closure: Promise<void> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined, retryDelayMs = policy.minRetryMs;
  let releaseCustody: (() => void) | undefined, walWatch: FSWatcher | undefined;
  const deferred = new Set<Lane>();

  const admit = (start: ReadLaneStart) => withOperationProof(() => {
    owner.assertProfileRuntime();
    owner.checks.assertReadOnlyAuthorityDatabase(start.path);
    if (!sameDirectory(readLaneSourceIdentity(start.path), start.identity)) throw new Error("profile-database-open-source-changed");
  });
  const walBytes = () => {
    const size = Number(fileStatus(walPath, true)?.size ?? 0);
    walPeakBytes = Math.max(walPeakBytes, size);
    return size;
  };

  const settleRequest = (request: LaneReadRequest, outcome: { reply: DashboardReadReply } | { error: Error }) => {
    if (!request.waiting) return;
    request.waiting = false;
    if (request.slot !== undefined && slots.get(request.slot) === request) slots.delete(request.slot);
    request.release();
    if ("reply" in outcome) request.settle.resolve(outcome.reply);
    else request.settle.reject(outcome.error);
  };
  const detach = (request: LaneReadRequest, error: Error) => {
    if (!request.waiting) return;
    settleRequest(request, { error });
    const { lane } = request;
    const held = lane.held.indexOf(request);
    if (held !== -1) lane.held.splice(held, 1);
    else if (lane.sent.has(request.id)) {
      const message: LaneRequest = { kind: "cancel", id: request.id };
      lane.worker?.postMessage(message);
    }
  };
  const laneOf = (definition: LaneReadDefinition<unknown, unknown>): Lane => {
    const lane = lanes.get(definition.lane) ?? lanes.get("navigation");
    if (lane === undefined) throw new Error("read-lane-unrouted");
    return lane;
  };

  const canPost = (lane: Lane) => !closing && lane.ready && lane.worker !== undefined;
  const post = (lane: Lane, request: LaneReadRequest) => {
    if (lane.worker === undefined) throw new Error("read-lane-post-unready");
    const message: LaneRequest = { kind: "read", id: request.id, beginSeq: dispatchSeq, module: request.definition.module,
      name: request.definition.name, key: request.key, args: request.args, priority: request.priority, nowMs: clock.nowMs(), processRevision: request.processRevision,
      processFacts: request.processFacts };
    try { lane.worker.postMessage(message); }
    catch (error) {
      settleRequest(request, { error: error instanceof Error ? error : new Error("read-lane-send-failed", { cause: error }) });
      return;
    }
    request.postedSeq = message.beginSeq;
    lane.sent.set(request.id, request);
  };
  const flush = (lane: Lane) => {
    const held = lane.held.splice(0);
    for (const priority of ["initial-snapshot", "interactive", "background"] as const) {
      for (const request of held) if (request.priority === priority) post(lane, request);
    }
  };

  const beginCheckpoint = () => {
    if (checkpointing || closing) return;
    const lane = lanes.get("navigation");
    if (lane?.worker === undefined || !lane.ready) { scheduleRetry(); return; }
    checkpointing = true;
    const id = ++messageId;
    const message: LaneRequest = { kind: "checkpoint", id };
    try { lane.worker.postMessage(message); }
    catch { finishCheckpoint(undefined); return; }
    lane.checkpoint = id;
  };
  function scheduleRetry() {
    if (closing || retryTimer !== undefined) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (closing) return;
      if (walBytes() === 0) { retryDelayMs = policy.minRetryMs; return; }
      beginCheckpoint();
    }, retryDelayMs);
    retryTimer.unref();
    retryDelayMs = Math.min(retryDelayMs * 2, policy.maxRetryMs);
  }
  const observeWal = () => {
    if (!checkpointing && retryTimer === undefined && walBytes() > policy.thresholdBytes) beginCheckpoint();
  };
  function finishCheckpoint(row: (z.infer<typeof CheckpointRowSchema> & z.infer<typeof CheckpointSpanSchema>) | undefined) {
    checkpointing = false;
    const after = walBytes();
    if (row !== undefined) checkpoints.push(Object.freeze({ atMs: clock.nowMs(), ...row, walBytesAfter: after }));
    if (row === undefined || row.busy !== 0 || after > 0) scheduleRetry();
    else retryDelayMs = policy.minRetryMs;
  }

  const takeCheckpointCustody = (fail: (error: unknown) => void) => {
    if (releaseCustody !== undefined || closing) return;
    releaseCustody = database.history.holdCheckpointCustody();
    walWatch = watch(dirname(walPath), { persistent: false }, (_event, name) => {
      if (name !== walName && name !== null) return;
      try { observeWal(); } catch (error) { fail(error); }
    });
    walWatch.on("error", fail);
    observeWal();
  };
  const returnCheckpointCustody = () => {
    walWatch?.close();
    walWatch = undefined;
    releaseCustody?.();
    releaseCustody = undefined;
  };

  const onReply = (lane: Lane, proveCustody: () => void, fail: (error: unknown) => void, message: unknown) => {
    const reply: LaneReply = ReplySchema.parse(message);
    if (reply.kind === "ready") {
      lane.ready = true;
      if (lane.name === "navigation") { takeCheckpointCustody(fail); startDeferredLanes(); }
      flush(lane);
      return;
    }
    if (reply.kind === "checkpoint" || reply.kind === "checkpoint-failed") {
      if (lane.checkpoint !== reply.id) throw new Error("read-lane-reply-unexpected");
      lane.checkpoint = undefined;
      finishCheckpoint(reply.kind === "checkpoint" ? { busy: reply.busy, log: reply.log, checkpointed: reply.checkpointed,
        startedAtMs: reply.startedAtMs, finishedAtMs: reply.finishedAtMs } : undefined);
      return;
    }
    if (reply.kind === "cancelled") {
      const request = lane.sent.get(reply.id);
      if (request === undefined || request.waiting) throw new Error("read-lane-reply-unexpected");
      lane.sent.delete(reply.id);
      return;
    }
    const batch = reply.ids.map(id => lane.sent.get(id));
    const [first] = batch;
    if (first === undefined || !batch.every(request => request !== undefined && request.key === first.key
      && request.processRevision === first.processRevision
      && (reply.kind === "read-failed" || (request.postedSeq !== undefined && request.postedSeq <= reply.beginSeq && reply.beginSeq <= dispatchSeq)))
      || (reply.kind === "read" && reply.position.processRevision !== first.processRevision)) throw new Error("read-lane-reply-unexpected");
    lane.consecutiveFailures = 0;
    let outcome: { reply: DashboardReadReply } | { error: Error };
    try {
      proveCustody();
      outcome = reply.kind === "read"
        ? { reply: Object.freeze({ body: reply.body, position: reply.position, cached: reply.cached, beginSeq: reply.beginSeq }) }
        : { error: reply.code === undefined ? new ReadLaneReadError(reply.message) : new AuthoritySnapshotChangedError() };
    } catch (error) { outcome = { error: error instanceof Error ? error : new Error("read-lane-admission-failed", { cause: error }) }; }
    for (const request of batch) {
      if (request === undefined) continue;
      lane.sent.delete(request.id);
      settleRequest(request, outcome);
    }
  };

  function startDeferredLanes() {
    if (closing) return;
    for (const lane of deferred) {
      deferred.delete(lane);
      try {
        launch(lane);
      } catch (error) {
        const failure = error instanceof Error ? error : new Error("read-lane-start-failed", { cause: error });
        failLane(lane, failure);
      }
    }
  }
  function failDeferredLanes(failure: Error) {
    for (const lane of deferred) {
      deferred.delete(lane);
      failLane(lane, failure);
    }
  }
  const failLane = (lane: Lane, failure: Error) => {
    lane.failure = failure;
    lane.initialReady.reject(failure);
    if (lane.name === "navigation") { returnCheckpointCustody(); failDeferredLanes(failure); }
    for (const request of lane.held.splice(0)) settleRequest(request, { error: failure });
  };

  const recoverExited = (lane: Lane, cause: Error) => {
    Atomics.store(gate, readingAt(lane.index), 0);
    Atomics.notify(gate, readingAt(lane.index));
    if (lane.name === "navigation") {
      returnCheckpointCustody();
      Atomics.store(gate, GATE_FLAG, 0);
      Atomics.notify(gate, GATE_FLAG);
    }
    if (lane.checkpoint !== undefined) { lane.checkpoint = undefined; finishCheckpoint(undefined); }
    const sent = [...lane.sent.values()];
    lane.sent.clear();
    for (const request of sent) settleRequest(request, { error: closing ? new ReadLaneClosedError() : new ReadLaneRestartedError(cause) });
  };

  const launch = (lane: Lane) => {
    const start = prepareReadLaneStart(owner, database, lane.name);
    const original = starts.get(lane.name);
    if (original === undefined || !sameDirectory(original.identity, start.identity)) throw new Error("profile-database-open-source-changed");
    let custodyUnchanged: (() => boolean) | undefined;
    const proveCustody = () => {
      const previous = custodyUnchanged;
      custodyUnchanged = undefined;
      if (previous?.()) { custodyUnchanged = previous; return; }
      const unchanged = owner.checks.observeDashboardReadCustody(start.path);
      admit(start);
      if (unchanged?.()) custodyUnchanged = unchanged;
    };
    const releaseSource = database.history.retainDashboardReadSource(owner, start.identity);
    let worker: Worker;
    try {
      worker = new Worker(entry, { name: `relay-dashboard-read-${lane.name}`, workerData: { start, gate, clock: clock === systemClock ? "system" : "host" },
        execArgv: workerExecArgv(), env: workerBootstrapEnvironment() });
    } catch (error) { releaseSource(); throw error; }
    lane.worker = worker;
    lane.ready = false;
    const bootStartedAt = clock.nowMs();
    let booted = false;
    let failure: Error | undefined;
    const fail = (error: unknown) => {
      failure ??= error instanceof Error ? error : new Error("read-lane-reply-invalid", { cause: error });
      void worker.terminate();
    };
    worker.on("message", (message: unknown) => {
      if (failure !== undefined) return;
      try {
        onReply(lane, proveCustody, fail, message);
        if (lane.ready && !booted) {
          booted = true;
          bootMs.push(clock.nowMs() - bootStartedAt);
          lane.initialReady.resolve();
        }
      } catch (error) { fail(error); }
    });
    worker.on("error", (error: unknown) => { failure ??= error instanceof Error ? error : new Error("read-lane-worker-failed", { cause: error }); });
    worker.on("messageerror", (error: Error) => { failure ??= error; void worker.terminate(); });
    lane.exited = new Promise<void>(resolve => worker.once("exit", code => {
      releaseSource();
      lane.worker = undefined;
      lane.ready = false;
      const cause = failure ?? new Error(`read-lane-exited: ${String(code)}`);
      recoverExited(lane, cause);
      resolve();
      if (closing) return;
      lane.consecutiveFailures += 1;
      if (lane.consecutiveFailures > LANE_RESTART_LIMIT) {
        failLane(lane, cause);
        return;
      }
      restarts += 1;
      try {
        launch(lane);
      } catch (error) {
        failLane(lane, error instanceof Error ? error : new Error("read-lane-restart-failed", { cause: error }));
      }
    }));
  };

  const abandonStart = (error: unknown): never => {
    closing = true;
    for (const lane of lanes.values()) void lane.worker?.terminate();
    throw new ReadLaneStartError(error, Promise.all([...lanes.values()].map(lane => lane.exited)).then(() => undefined));
  };
  try {
    for (const name of names) {
      const lane: Lane = { name, index: laneIndex(name), worker: undefined, ready: false, held: [], sent: new Map(), checkpoint: undefined,
        initialReady: Promise.withResolvers(),
        consecutiveFailures: 0, failure: undefined, exited: Promise.resolve() };
      lanes.set(name, lane);
    }
    for (const lane of lanes.values()) {
      if (lane.name === "navigation" || input.start === "parallel") {
        launch(lane);
      } else {
        deferred.add(lane);
      }
    }
  } catch (error) { abandonStart(error); }

  const ready = Promise.all([...lanes.values()].map(lane => lane.initialReady.promise)).then(() => undefined);
  ready.catch(() => {});
  return Object.freeze({
    ready,
    read<Args>(definition: LaneReadDefinition<Args, unknown>, args: Args, options: DashboardReadOptions = {}): Promise<DashboardReadReply> {
      if (closing) return Promise.reject(new ReadLaneClosedError());
      const registered = definitions.get(definition.id);
      if (registered === undefined) return Promise.reject(new Error("read-lane-read-unknown"));
      const lane = laneOf(registered);
      if (lane.failure !== undefined) return Promise.reject(lane.failure);
      const admitted = registered.args.safeParse(args);
      if (!admitted.success) return Promise.reject(admitted.error);
      const parsed: unknown = admitted.data;
      if (options.initialSnapshot === true && registered.priority !== "interactive") return Promise.reject(new Error("read-lane-snapshot-priority-refused"));
      const priority = options.initialSnapshot === true ? "initial-snapshot" : registered.priority;
      if (registered.processFacts && options.processFacts === undefined) return Promise.reject(new Error("read-lane-process-facts-required"));
      const processRevision = registered.processFacts ? options.processFacts?.revision ?? null : null;
      const processFacts = registered.processFacts ? options.processFacts?.facts ?? null : null;
      const signal = options.signal;
      const onAbort = () => { detach(request, signal?.reason instanceof Error ? signal.reason : new Error("read-aborted")); };
      const request: LaneReadRequest = { id: ++messageId, dispatchSeq: ++dispatchSeq, lane, definition: registered, priority, args: parsed,
        key: canonicalJsonStringify({ lane: lane.name, read: registered.id, args: parsed }), processRevision, processFacts,
        slot: options.slot === undefined ? undefined : canonicalJsonStringify(options.slot), settle: Promise.withResolvers(),
        release: () => signal?.removeEventListener("abort", onAbort), waiting: true, postedSeq: undefined };
      if (signal?.aborted === true) { onAbort(); return request.settle.promise; }
      signal?.addEventListener("abort", onAbort, { once: true });
      if (request.slot !== undefined) {
        const previous = slots.get(request.slot);
        slots.set(request.slot, request);
        if (previous !== undefined) detach(previous, new ReadSupersededError());
      }
      if (canPost(lane)) post(lane, request);
      else lane.held.push(request);
      return request.settle.promise;
    },
    status: () => Object.freeze({ walPeakBytes, checkpoints: Object.freeze([...checkpoints]), restarts, retryPending: retryTimer !== undefined,
      bootMs: Object.freeze([...bootMs]) }),
    close(onForcedExit?: (error: Error) => void): Promise<void> {
      return closure ??= (async () => {
        closing = true;
        for (const lane of lanes.values()) lane.initialReady.reject(new ReadLaneClosedError());
        returnCheckpointCustody();
        deferred.clear();
        if (retryTimer !== undefined) clearTimeout(retryTimer);
        retryTimer = undefined;
        const exits = await Promise.allSettled([...lanes.values()].map(async lane => {
          for (const request of lane.held.splice(0)) settleRequest(request, { error: new ReadLaneClosedError() });
          const worker = lane.worker;
          if (worker === undefined) return;
          let forceReason: Error | undefined;
          if (lane.ready) {
            const message: LaneRequest = { kind: "close" };
            try { worker.postMessage(message); }
            catch (cause) { forceReason = new Error(`dashboard read lane shutdown delivery failed: ${lane.name}`, { cause }); }
            if (forceReason === undefined) {
              if (await exitsWithin(lane.exited, LANE_CLOSE_GRACE_MS)) return;
              forceReason = new Error(`dashboard read lane exceeded its graceful shutdown deadline: ${lane.name}`);
            }
          }
          if (!await exitsWithin(Promise.all([worker.terminate(), lane.exited]), LANE_EXIT_PROOF_MS)) {
            throw new Error(`dashboard read lane exit unobserved: ${lane.name}`, { cause: forceReason });
          }
          if (forceReason !== undefined) onForcedExit?.(forceReason);
        }));
        const failures: unknown[] = [];
        for (const exit of exits) if (exit.status === "rejected") failures.push(exit.reason);
        if (failures.length > 0) throw new AggregateError(failures, "dashboard read lane closure unproved");
      })();
    },
  });
}
