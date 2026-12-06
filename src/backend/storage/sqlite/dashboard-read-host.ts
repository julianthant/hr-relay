import { channel } from "node:diagnostics_channel";
import { watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isMainThread, parentPort, Worker, workerData, type MessagePort } from "node:worker_threads";
import { z } from "zod";
import type { AuthorityTableName } from "../../../models/config/authority.js";
import { workerBootstrapEnvironment } from "../../../models/config/secrets.js";
import { systemClock, type Clock } from "../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { withOperationProof } from "../configuration/credential-safe-file.js";
import { fileStatus, sameDirectory } from "../file-identity.js";
import { existingDatabaseLocation } from "./authority-connection.js";
import { AuthoritySnapshotChangedError } from "./authority-errors.js";
import type { AuthorityDatabase } from "./authority-database.js";
import { backendEntry, workerExecArgv } from "../../app/host/backend-entry.js";
import { admitReadLane, openReadLane, prepareReadLaneStart, readLaneLogSources, ReadLaneNameSchema, readLaneSourceIdentity, type ReadLaneName, type ReadLaneStart } from "./read-lane-admission.js";

const LANE_BUSY_TIMEOUT_MS = 250;
const LANE_TRANSACTION_EXIT_CODE = 70;
const LANE_FAILURE_EXIT_CODE = 71;
const LANE_RESTART_LIMIT = 3;
const LANE_CLOSE_GRACE_MS = 2_000;
const LANE_EXIT_PROOF_MS = 5_000;
export const readLaneSlices = channel("relay.dashboard.read-lane-slice");
export const ReadLaneSliceSchema = z.strictObject({
  read: z.string(), lane: ReadLaneNameSchema, elapsedMs: z.number().nonnegative(),
  outcome: z.enum(["yielded", "completed", "failed"]),
});
export const WAL_CHECKPOINT_DEFAULTS: Readonly<{ thresholdBytes: number; minRetryMs: number; maxRetryMs: number }> = Object.freeze({ thresholdBytes: 4 * 1024 * 1024, minRetryMs: 250, maxRetryMs: 2_000 });

export const ReadPositionSchema = z.strictObject({
  source: z.string().min(1),
  schemaVersion: z.number().int().positive(),
  schemaCookie: z.number().int(),
  authorityGeneration: z.number().int().nonnegative(),
  changeLogSeq: z.number().int().nonnegative(),
  timelineThrough: z.number().int().nonnegative().nullable(),
  processRevision: z.number().int().nonnegative().nullable(),
  validUntil: z.number().int().nullable(),
});
export type ReadPosition = z.infer<typeof ReadPositionSchema>;

export interface LaneReadContext {
  readonly start: ReadLaneStart;
  readonly native: AuthorityDatabase;
  readonly history: AuthorityDatabase;
  readonly logs: ReturnType<typeof readLaneLogSources>;
  readonly nowMs: number;
  readonly processFacts: unknown;
  snapshotAt(position: Readonly<Pick<ReadPosition, "schemaVersion" | "schemaCookie" | "authorityGeneration" | "changeLogSeq">>): void;
  retain(resource: Readonly<{ close(): void; inTransaction(): boolean }>): void;
}

export type LaneWarmContext = Pick<LaneReadContext, "start" | "native" | "history" | "nowMs" | "retain">;

type AtomicLaneRead<Args, Result> = {
  readonly priority: "interactive" | "background";
  readonly source?: never;
  run(this: void, context: LaneReadContext, args: Args): Result;
  readonly chunks?: never;
};
type ChunkedLaneRead<Args, Result> = {
  readonly priority: "background";
  readonly source?: "native";
  readonly jsonBody?: true;
  readonly run?: never;
  chunks(this: void, context: LaneReadContext, args: Args): Generator<void, Result, void>;
};
type LaneReadExecution<Args, Result> = AtomicLaneRead<Args, Result> | ChunkedLaneRead<Args, Result>;

export type LaneReadDefinition<Args, Result> = LaneReadExecution<Args, Result> & {
  readonly id: string;
  readonly module: string;
  readonly name: string;
  readonly lane: ReadLaneName;
  readonly tables: readonly AuthorityTableName[];
  readonly cache: boolean;
  readonly ignoreSettingsCommands: boolean;
  readonly timeline: boolean;
  readonly processFacts: boolean;
  readonly cacheMs: number | undefined;
  readonly args: z.ZodType<Args>;
  readonly warm: ((context: LaneWarmContext) => void) | undefined;
  readonly prebuild: ((context: LaneWarmContext) => void) | undefined;
  readonly sourceProof: "per-statement" | "per-read";
};

const definitions = new Map<string, LaneReadDefinition<unknown, unknown>>();
const laneReadId = (module: string, name: string) => `${module}#${name}`;

type LaneReadOptions<Args> = Readonly<{
  lane: ReadLaneName; args: z.ZodType<Args>; tables?: readonly AuthorityTableName[]; cache?: boolean; ignoreSettingsCommands?: boolean;
  timeline?: boolean; processFacts?: boolean; cacheMs?: number;
  warm?(context: LaneWarmContext): void; prebuild?(context: LaneWarmContext): void; sourceProof?: "per-statement" | "per-read";
}>;

export function defineLaneRead<Args, Result>(module: string, name: string, spec: LaneReadOptions<Args> & AtomicLaneRead<Args, Result>): LaneReadDefinition<Args, Result> & AtomicLaneRead<Args, Result>;
export function defineLaneRead<Args, Result>(module: string, name: string, spec: LaneReadOptions<Args> & ChunkedLaneRead<Args, Result>): LaneReadDefinition<Args, Result> & ChunkedLaneRead<Args, Result>;
export function defineLaneRead<Args, Result>(module: string, name: string, spec: LaneReadOptions<Args> & LaneReadExecution<Args, Result>): LaneReadDefinition<Args, Result> {
  const id = laneReadId(module, name);
  if (definitions.has(id)) throw new Error(`read-lane-read-duplicate: ${name}`);
  const execution = spec.chunks === undefined ? { priority: spec.priority, run: spec.run }
    : { priority: spec.priority, chunks: spec.chunks, ...(spec.source === undefined ? {} : { source: spec.source }),
      ...(spec.jsonBody === undefined ? {} : { jsonBody: spec.jsonBody }) };
  const definition: LaneReadDefinition<Args, Result> = Object.freeze({ id, module, name, lane: spec.lane, ...execution,
    tables: Object.freeze([...spec.tables ?? []]), cache: spec.cache !== false && (spec.tables?.length ?? 0) > 0,
    ignoreSettingsCommands: spec.ignoreSettingsCommands ?? false, timeline: spec.timeline ?? false, processFacts: spec.processFacts ?? false,
    cacheMs: spec.cacheMs, args: spec.args, warm: spec.warm, prebuild: spec.prebuild,
    sourceProof: spec.sourceProof ?? "per-statement" });
  definitions.set(id, definition);
  return definition;
}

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

const LANE_COUNT = ReadLaneNameSchema.options.length;
const GATE_FLAG = 0;
const GATE_LENGTH = 1 + LANE_COUNT;
const laneIndex = (name: ReadLaneName) => ReadLaneNameSchema.options.indexOf(name);
const readingAt = (lane: number) => 1 + lane;

const RequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("read"), id: z.number().int().positive(), beginSeq: z.number().int().nonnegative(), module: z.string().min(1), name: z.string().min(1), key: z.string().min(1), args: z.unknown(),
    priority: z.enum(["initial-snapshot", "interactive", "background"]), nowMs: z.number().int(), processRevision: z.number().int().nonnegative().nullable(), processFacts: z.unknown() }),
  z.strictObject({ kind: z.literal("cancel"), id: z.number().int().positive() }),
  z.strictObject({ kind: z.literal("checkpoint"), id: z.number().int().positive() }),
  z.strictObject({ kind: z.literal("close") }),
]);
type LaneRequest = z.infer<typeof RequestSchema>;
type LaneReadMessage = Extract<LaneRequest, { kind: "read" }>;
const LaneDataSchema = z.strictObject({ start: z.unknown(), gate: z.instanceof(Int32Array), clock: z.enum(["system", "host"]) });
const CheckpointRowSchema = z.strictObject({ busy: z.number().int(), log: z.number().int(), checkpointed: z.number().int() });
const CheckpointSpanSchema = z.strictObject({ startedAtMs: z.number(), finishedAtMs: z.number() });
const ReadIdsSchema = z.array(z.number().int().positive()).min(1);
const ReplySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("ready") }),
  z.strictObject({ kind: z.literal("read"), ids: ReadIdsSchema, body: z.string(), position: ReadPositionSchema, cached: z.boolean(),
    beginSeq: z.number().int().nonnegative() }),
  z.strictObject({ kind: z.literal("read-failed"), ids: ReadIdsSchema, message: z.string().min(1),
    code: z.literal("STORAGE_SNAPSHOT_CHANGED").optional() }),
  z.strictObject({ kind: z.literal("cancelled"), id: z.number().int().positive() }),
  z.strictObject({ kind: z.literal("checkpoint"), id: z.number().int().positive(), ...CheckpointRowSchema.shape, ...CheckpointSpanSchema.shape }),
  z.strictObject({ kind: z.literal("checkpoint-failed"), id: z.number().int().positive(), message: z.string().min(1) }),
]);
type LaneReply = z.infer<typeof ReplySchema>;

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
      const unchanged = owner.observeDashboardReadCustody(start.path);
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

interface CacheEntry {
  readonly body: string;
  position: ReadPosition;
  beginSeq: number;
}

interface ReadJob {
  readonly requests: LaneReadMessage[];
  chunks?: { iterator: Generator<void, unknown, void>; position: ReadPosition };
  restarted?: true;
}

function runReadLane(port: MessagePort, data: unknown, readModules: ReadonlyMap<string, () => Promise<unknown>>) {
  const { start: record, gate, clock } = LaneDataSchema.parse(data);
  const lane = admitReadLane(record);
  const { start } = lane;
  if (gate.length !== GATE_LENGTH || !(gate.buffer instanceof SharedArrayBuffer)) throw new Error("read-lane-gate-invalid");
  const self = laneIndex(start.lane);
  const { native, history } = openReadLane(lane, LANE_BUSY_TIMEOUT_MS);
  const resources: Readonly<{ close(): void; inTransaction(): boolean }>[] = [];
  const logs = readLaneLogSources(start, LANE_BUSY_TIMEOUT_MS, resource => { resources.push(resource); });
  let checkpoint: DatabaseSync | undefined;
  try {
    if (start.checkpoint) {
      lane.admission.checks.assertCheckpointOnlyDatabase(start.path);
      checkpoint = new DatabaseSync(existingDatabaseLocation(start.path), { timeout: 0, allowExtension: false, defensive: true,
        enableDoubleQuotedStringLiterals: false, readBigInts: false, returnArrays: false });
      checkpoint.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=0");
      lane.assertSource();
    }
  } catch (error) { checkpoint?.close(); native.close(); throw error; }
  const source = [start.identity, start.historyArchive?.identity].filter(identity => identity !== undefined)
    .map(identity => `${identity.device}:${identity.inode}`).join("+") + `@${String(start.cursorOffset)}`;
  const cache = new Map<string, CacheEntry>();
  const checkpoints: number[] = [];
  const queueByPriority: Record<LaneReadMessage["priority"], ReadJob[]> = { "initial-snapshot": [], interactive: [], background: [] };
  const queues = Object.values(queueByPriority);
  let scheduled = false, closed = false, gateWait = false, waitingForReaders = false;
  let loading = false;
  const unloaded = new Map(readModules);
  const leftInTransaction = () => native.history.hasOpenTransaction() || history.history.hasOpenTransaction() || resources.some(resource => resource.inTransaction());
  const close = () => {
    closed = true;
    for (const resource of resources.splice(0)) resource.close();
    checkpoint?.close();
    native.close();
    port.close();
  };
  const send = (reply: LaneReply) => { port.postMessage(reply); };
  const proved = <T>(definition: LaneReadDefinition<unknown, unknown>, read: () => T): T => {
    if (definition.sourceProof === "per-read") return lane.withProvedSource(read);
    lane.assertSource();
    return read();
  };

  const serve = (definition: LaneReadDefinition<unknown, unknown>, message: LaneReadMessage, job: ReadJob) => {
    const args = definition.args.parse(message.args);
    const database = definition.source === "native" ? native : history;
    const cached = definition.cache ? cache.get(message.key) : undefined;
    return database.withAuthorityReadSnapshot(() => proved(definition, () => {
      const nowMs = clock === "system" ? systemClock.nowMs() : message.nowMs;
      const meta = database.getMeta(), change = database.changes.capturedChangeKey();
      const timelineThrough = definition.timeline ? database.authority.timelineEvents.highWaterMark() : null;
      const base = { source, schemaVersion: meta.schemaVersion, schemaCookie: change.schemaCookie, authorityGeneration: meta.authorityGeneration };
      if (job.chunks === undefined && cached !== undefined) {
        const held = cached.position;
        const reusable = held.source === base.source && held.schemaVersion === base.schemaVersion && held.schemaCookie === base.schemaCookie
          && (held.validUntil === null || nowMs < held.validUntil)
          && held.processRevision === message.processRevision && held.timelineThrough === timelineThrough
          && database.changes.readChangeInterval(held.changeLogSeq, definition.tables, definition.ignoreSettingsCommands).clear;
        if (reusable) {
          cached.position = { ...held, authorityGeneration: base.authorityGeneration, changeLogSeq: change.changeLogSeq };
          cached.beginSeq = message.beginSeq;
          return { body: cached.body, position: cached.position, cached: true, beginSeq: cached.beginSeq };
        }
      }
      let own: Parameters<LaneReadContext["snapshotAt"]>[0] | undefined;
      const context: LaneReadContext = { start, native, history, logs, nowMs, processFacts: message.processFacts,
        snapshotAt: position => {
          if (definition.chunks !== undefined) throw new Error("read-lane-chunk-snapshot-override");
          own = { schemaVersion: position.schemaVersion, schemaCookie: position.schemaCookie,
            authorityGeneration: position.authorityGeneration, changeLogSeq: position.changeLogSeq };
        },
        retain: resource => { resources.push(resource); } };
      const position: ReadPosition = { ...base, changeLogSeq: change.changeLogSeq, timelineThrough,
        processRevision: message.processRevision, validUntil: definition.cacheMs === undefined ? null : nowMs + definition.cacheMs };
      let result: unknown;
      if (definition.chunks === undefined) result = definition.run(context, args);
      else {
        const previous = job.chunks?.position;
        if (previous !== undefined && (previous.schemaCookie !== position.schemaCookie || previous.timelineThrough !== position.timelineThrough
          || (definition.tables.length === 0 ? previous.authorityGeneration !== position.authorityGeneration || previous.changeLogSeq !== position.changeLogSeq
            : !database.changes.readChangeInterval(previous.changeLogSeq, definition.tables, definition.ignoreSettingsCommands).clear))) {
          if (definition.tables.length === 0 || job.restarted === true) throw new AuthoritySnapshotChangedError();
          delete job.chunks;
          job.restarted = true;
        }
        const iterator = job.chunks?.iterator ?? definition.chunks(context, args);
        const next = iterator.next();
        if (!next.done) { job.chunks = { iterator, position }; return undefined; }
        result = next.value;
      }
      const body = definition.chunks !== undefined && definition.jsonBody === true ? z.string().parse(result) : JSON.stringify(result);
      const completed = { ...position, ...own };
      if (definition.cache) cache.set(message.key, { body, position: completed, beginSeq: message.beginSeq });
      return { body, position: completed, cached: false, beginSeq: message.beginSeq };
    }));
  };

  const tryEnterRead = () => {
    Atomics.store(gate, readingAt(self), 1);
    if (Atomics.load(gate, GATE_FLAG) === 0 || checkpoints.length > 0) return true;
    Atomics.store(gate, readingAt(self), 0);
    Atomics.notify(gate, readingAt(self));
    return false;
  };
  const waitForGate = () => {
    gateWait = true;
    const resume = () => { gateWait = false; schedule(); };
    const wait = Atomics.waitAsync(gate, GATE_FLAG, 1);
    if (wait.async) void wait.value.then(resume);
    else resume();
  };
  const leaveRead = () => {
    Atomics.store(gate, readingAt(self), 0);
    Atomics.notify(gate, readingAt(self));
  };

  const reserveCheckpoint = () => {
    if (waitingForReaders) return false;
    Atomics.store(gate, GATE_FLAG, 1);
    for (let other = 0; other < LANE_COUNT; other++) {
      if (other === self) continue;
      const wait = Atomics.waitAsync(gate, readingAt(other), 1);
      if (!wait.async) continue;
      waitingForReaders = true;
      void wait.value.then(() => { waitingForReaders = false; schedule(); });
      return false;
    }
    return true;
  };

  const runCheckpoint = (id: number): LaneReply => {
    const startedAtMs = systemClock.nowMs();
    try {
      if (checkpoint === undefined) throw new Error("read-lane-checkpoint-unowned");
      lane.assertSource();
      const row = CheckpointRowSchema.parse(checkpoint.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get());
      return { kind: "checkpoint", id, ...row, startedAtMs, finishedAtMs: systemClock.nowMs() };
    } catch (error) {
      return { kind: "checkpoint-failed", id, message: error instanceof Error ? error.message : "read-lane-checkpoint-failed" };
    } finally {
      Atomics.store(gate, GATE_FLAG, 0);
      Atomics.notify(gate, GATE_FLAG);
    }
  };

  const runRead = (definition: LaneReadDefinition<unknown, unknown>, job: ReadJob, queue: ReadJob[]) => {
    const started = readLaneSlices.hasSubscribers ? systemClock.monotonicMs() : undefined;
    const twins = job.requests, picked = twins[0];
    if (job.chunks === undefined) {
      const pending = picked.priority === "initial-snapshot" ? [queue, queueByPriority.interactive] : [queue];
      for (const candidates of pending) {
        for (let index = 0; index < candidates.length;) {
          const queued = candidates[index];
          if (queued.chunks === undefined && queued.requests[0].key === picked.key && queued.requests[0].processRevision === picked.processRevision) {
            twins.push(...queued.requests);
            candidates.splice(index, 1);
          } else index += 1;
        }
      }
    }
    const ids = twins.map(twin => twin.id);
    const latest = twins.reduce((last, twin) => twin.beginSeq > last.beginSeq ? twin : last);
    let reply: LaneReply | undefined;
    try {
      const result = serve(definition, latest, job);
      if (result === undefined) queue.unshift(job);
      else reply = { kind: "read", ids, ...result };
    }
    catch (error) {
      reply = { kind: "read-failed", ids, message: error instanceof Error && error.message !== "" ? error.message : "read-lane-read-failed",
        ...(error instanceof AuthoritySnapshotChangedError ? { code: error.code } : {}) };
    }
    if (leftInTransaction()) process.exit(LANE_TRANSACTION_EXIT_CODE);
    if (reply !== undefined) send(reply);
    leaveRead();
    if (started !== undefined) readLaneSlices.publish({ read: definition.name, lane: start.lane, elapsedMs: systemClock.monotonicMs() - started,
      outcome: reply === undefined ? "yielded" : reply.kind === "read" ? "completed" : "failed" });
  };

  const accept = (input: unknown) => {
    const message = RequestSchema.parse(input);
    if (message.kind === "close") { close(); return; }
    if (message.kind === "checkpoint") {
      if (checkpoint === undefined) throw new Error("read-lane-checkpoint-unowned");
      checkpoints.push(message.id);
      return;
    }
    if (message.kind === "cancel") {
      for (const queue of queues) {
        const jobIndex = queue.findIndex(queued => queued.requests.some(request => request.id === message.id));
        if (jobIndex === -1) continue;
        const { requests } = queue[jobIndex];
        requests.splice(requests.findIndex(request => request.id === message.id), 1);
        if (requests.length === 0) queue.splice(jobIndex, 1);
        send({ kind: "cancelled", id: message.id });
        return;
      }
      return;
    }
    queueByPriority[message.priority].push({ requests: [message] });
  };
  function takeRead() {
    const queue = queues.find(pending => pending.length > 0);
    if (queue === undefined || loading) return;
    const job = queue[0];
    const message = job.requests[0];
    const definition = definitions.get(laneReadId(message.module, message.name));
    const load = definition === undefined ? unloaded.get(message.module) : undefined;
    if (load !== undefined) {
      loading = true;
      void load().then(() => {
        unloaded.delete(message.module);
        loading = false;
        schedule();
      }, () => process.exit(LANE_FAILURE_EXIT_CODE));
      return;
    }
    const priority = message.priority === "initial-snapshot" ? "interactive" : message.priority;
    if (definition?.priority !== priority) {
      queue.shift();
      send({ kind: "read-failed", ids: [message.id], message: "read-lane-read-unknown" });
      return;
    }
    if (!tryEnterRead()) { waitForGate(); return; }
    queue.shift();
    runRead(definition, job, queue);
  }
  const step = () => {
    scheduled = false;
    if (closed) return;
    const id = checkpoints[0];
    if (id !== undefined && reserveCheckpoint()) {
      checkpoints.shift();
      send(runCheckpoint(id));
    } else takeRead();
    schedule();
  };
  function schedule() {
    const checkpointReady = checkpoints.length > 0 && !waitingForReaders;
    if (scheduled || closed || gateWait || (!checkpointReady && (loading || queues.every(queue => queue.length === 0)))) return;
    scheduled = true;
    setImmediate(() => {
      try { step(); } catch { process.exit(LANE_FAILURE_EXIT_CODE); }
    });
  }
  port.on("message", (input: unknown) => {
    try { accept(input); } catch { process.exit(LANE_FAILURE_EXIT_CODE); }
    schedule();
  });
  const warmContext = (): LaneWarmContext => ({ start, native, history, nowMs: systemClock.nowMs(), retain: resource => { resources.push(resource); } });
  const laneDefinitions = [...definitions.values()].filter(definition => definition.lane === start.lane);
  try {
    for (const definition of laneDefinitions) {
      const warm = definition.warm;
      if (warm !== undefined) history.withAuthorityReadSnapshot(() => proved(definition, () => { warm(warmContext()); }));
    }
  } catch (error) { close(); throw error; }
  if (leftInTransaction()) process.exit(LANE_TRANSACTION_EXIT_CODE);
  send({ kind: "ready" });
  for (const definition of laneDefinitions) {
    const prebuild = definition.prebuild;
    if (prebuild === undefined) continue;
    try {
      history.withAuthorityReadSnapshot(() => proved(definition, () => { prebuild(warmContext()); }));
    } catch { continue; }
  }
  if (leftInTransaction()) process.exit(LANE_TRANSACTION_EXIT_CODE);
}

export function runReadLaneWorker(readModules: ReadonlyMap<string, () => Promise<unknown>> = new Map()): void {
  if (!isMainThread && parentPort !== null) runReadLane(parentPort, workerData, readModules);
}
