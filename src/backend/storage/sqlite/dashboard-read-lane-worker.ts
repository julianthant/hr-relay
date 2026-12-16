import { DatabaseSync } from "node:sqlite";
import { isMainThread, parentPort, workerData, type MessagePort } from "node:worker_threads";
import { z } from "zod";
import { systemClock } from "../../../rules/time/clock.js";
import { existingDatabaseLocation } from "./authority-connection.js";
import { AuthoritySnapshotChangedError } from "./authority-errors.js";
import { CheckpointRowSchema, definitions, LaneDataSchema, laneGate, laneReadId, readLaneSlices, ReadLaneReadError, RequestSchema,
  type LaneReadContext, type LaneReadDefinition, type LaneReadMessage, type LaneReply, type LaneWarmContext, type ReadPosition } from "./dashboard-read-protocol.js";
import { ReadLaneStartSchema, admitReadLane, openReadLane, readLaneLogSources } from "./read-lane-admission.js";
import { noteLaneActivity, notedLaneLoads, readLaneActivity } from "./dashboard-read-lane-close.js";
import { prebuildAll, proved, warmModulesFor, warmNext, type LaneWarmer, type LaneWarmModules } from "./dashboard-read-lane-warm.js";
const { GATE_FLAG, GATE_LENGTH, laneIndex, readingAt } = laneGate;
const LANE_BUSY_TIMEOUT_MS = 250;
const LANE_TRANSACTION_EXIT_CODE = 70;
const LANE_FAILURE_EXIT_CODE = 71, mark = (phase: string) => { globalThis.relayLaneMark?.(phase); };
interface CacheEntry { readonly body: string; position: ReadPosition; beginSeq: number }
interface ReadJob {
  readonly requests: LaneReadMessage[];
  chunks?: { iterator: Generator<void, unknown, void>; position: ReadPosition };
  restarted?: true;
}
type ServingLane = Pick<LaneReadContext, "start" | "native" | "history" | "logs"> & Readonly<{ lane: ReturnType<typeof admitReadLane>; clock: "system" | "host"; source: string; cache: Map<string, CacheEntry>; resources: Parameters<LaneReadContext["retain"]>[0][] }>;
function serve({ lane, start, native, history, logs, clock, source, cache, resources }: ServingLane, definition: LaneReadDefinition<unknown, unknown>, message: LaneReadMessage, job: ReadJob) {
  const args = definition.args.parse(message.args);
  const database = definition.source === "native" ? native : history;
  const cached = definition.cache ? cache.get(message.key) : undefined;
  return database.withAuthorityReadSnapshot(() => proved(lane, definition, () => {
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
}
function runCheckpoint(lane: ServingLane["lane"], checkpoint: DatabaseSync | undefined, { gate, activity }: { gate: Int32Array; activity: Uint8Array }, id: number): LaneReply {
  const previous = readLaneActivity(activity);
  noteLaneActivity(activity, "checkpoint");
  const startedAtMs = systemClock.nowMs();
  try {
    if (checkpoint === undefined) throw new Error("read-lane-checkpoint-unowned");
    lane.assertSource();
    const row = CheckpointRowSchema.parse(checkpoint.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get());
    return { kind: "checkpoint", id, ...row, startedAtMs, finishedAtMs: systemClock.nowMs() };
  } catch (error) {
    return { kind: "checkpoint-failed", id, message: error instanceof Error ? error.message : "read-lane-checkpoint-failed" };
  } finally {
    noteLaneActivity(activity, previous);
    Atomics.store(gate, GATE_FLAG, 0);
    Atomics.notify(gate, GATE_FLAG);
  }
}
function runReadLane(port: MessagePort, data: unknown, readModules: ReadonlyMap<string, () => Promise<unknown>>, warm: LaneWarmModules) {
  const { start: record, gate, activity, clock } = LaneDataSchema.parse(data);
  mark("open-start"); const lane = admitReadLane(record);
  const { start } = lane;
  if ((gate.length !== GATE_LENGTH && gate.length !== GATE_LENGTH - 1) || !(gate.buffer instanceof SharedArrayBuffer)) throw new Error("read-lane-gate-invalid");
  const unloaded = notedLaneLoads(activity, readModules, { port, accept: input => { accept(input); } }), warmable = warmModulesFor(start.lane, warm, unloaded);
  const self = laneIndex(start.lane);
  const { native, history } = openReadLane(lane, LANE_BUSY_TIMEOUT_MS); mark("opened");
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
  const serving: ServingLane = { lane, start, native, history, logs, clock, source, cache, resources };
  const checkpoints: number[] = [];
  const queueByPriority: Record<LaneReadMessage["priority"], ReadJob[]> = { "initial-snapshot": [], interactive: [], background: [] };
  const queues = Object.values(queueByPriority);
  let scheduled = false, closed = false, gateWait = false, waitingForReaders = false, loading = false;
  const prebuilds: LaneReadDefinition<unknown, unknown>[] = [];
  const leftInTransaction = () => native.hasOpenTransaction() || history.hasOpenTransaction() || resources.some(resource => resource.inTransaction());
  const close = () => {
    closed = true; noteLaneActivity(activity, "closing");
    for (const resource of resources.splice(0)) resource.close();
    checkpoint?.close();
    native.close();
    port.close(); noteLaneActivity(activity, "closed");
    if (loading) process.exit(0);
  };
  const send = (reply: LaneReply) => { port.postMessage(reply); };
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
    Atomics.notify(gate, readingAt(self)); noteLaneActivity(activity, "idle");
  };
  const reserveCheckpoint = () => {
    if (waitingForReaders) return false;
    Atomics.store(gate, GATE_FLAG, 1);
    for (let other = 0; other < gate.length - 1; other++) {
      if (other === self) continue;
      const wait = Atomics.waitAsync(gate, readingAt(other), 1);
      if (!wait.async) continue;
      waitingForReaders = true;
      void wait.value.then(() => { waitingForReaders = false; schedule(); });
      return false;
    }
    return true;
  };
  const runRead = (definition: LaneReadDefinition<unknown, unknown>, job: ReadJob, queue: ReadJob[]) => {
    const started = readLaneSlices.hasSubscribers ? systemClock.monotonicMs() : undefined;
    const twins = job.requests, picked = twins[0]; noteLaneActivity(activity, `read ${definition.name}`);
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
      const result = serve(serving, definition, latest, job);
      if (result === undefined) queue.unshift(job);
      else reply = { kind: "read", ids, ...result };
    }
    catch (error) {
      reply = { kind: "read-failed", ids, causeCode: ReadLaneReadError.causeCode(error), message: error instanceof Error && error.message !== "" ? error.message : "read-lane-read-failed",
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
    const prerequisite = warm.prerequisites?.get(message.module) ?? message.module;
    const module = unloaded.has(prerequisite) ? prerequisite : message.module;
    const load = definition === undefined ? unloaded.get(module) : undefined;
    if (load !== undefined) {
      loading = true;
      void load().then(() => {
        unloaded.delete(module);
        loading = false; schedule();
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
  const idle = () => !loading && queues.every(queue => queue.length === 0);
  const warmer: LaneWarmer = { lane: start.lane, prebuilds, warmable, unloaded, enterRead: tryEnterRead, waitForGate, leaveRead, prebuild: selected => { prebuild(selected); },
    loading: active => { mark(active ? "warm-start" : "warm-end"); loading = active; if (!active) schedule(); }, fail: () => process.exit(LANE_FAILURE_EXIT_CODE) };
  const step = () => {
    scheduled = false;
    if (closed) return;
    const id = checkpoints[0];
    if (id !== undefined && reserveCheckpoint()) {
      checkpoints.shift();
      send(runCheckpoint(lane, checkpoint, { gate, activity }, id));
    } else if (idle()) warmNext(warmer);
    else takeRead();
    schedule();
  };
  function schedule() {
    const checkpointReady = checkpoints.length > 0 && !waitingForReaders;
    const warming = idle() && (prebuilds.length > 0 || warmable.some(module => unloaded.has(module)));
    if (scheduled || closed || gateWait || (!checkpointReady && !warming && (loading || queues.every(queue => queue.length === 0)))) return;
    scheduled = true;
    setImmediate(() => {
      try { step(); } catch { process.exit(LANE_FAILURE_EXIT_CODE); }
    });
  }
  port.on("message", (input: unknown) => {
    try { accept(input); } catch { process.exit(LANE_FAILURE_EXIT_CODE); }
    schedule();
  });
  const warmContext = (): LaneWarmContext => ({ start, native, history, logs, nowMs: systemClock.nowMs(), retain: resource => { resources.push(resource); } });
  function prebuild(selected: readonly LaneReadDefinition<unknown, unknown>[]) {
    noteLaneActivity(activity, `prebuilding ${selected.map(definition => definition.name).join()}`);
    prebuildAll({ lane, history, warmContext }, selected); noteLaneActivity(activity, "idle");
    if (leftInTransaction()) process.exit(LANE_TRANSACTION_EXIT_CODE);
  }
  const laneDefinitions = [...definitions.values()].filter(definition => definition.lane === start.lane);
  try {
    for (const definition of laneDefinitions) {
      const warm = definition.warm;
      if (warm !== undefined) history.withAuthorityReadSnapshot(() => proved(lane, definition, () => { warm(warmContext()); }));
    }
  } catch (error) { close(); throw error; }
  if (leftInTransaction()) process.exit(LANE_TRANSACTION_EXIT_CODE);
  mark("ready"); send({ kind: "ready" });
  prebuild(laneDefinitions);
  schedule();
}
export function runReadLaneWorker(readModules: ReadonlyMap<string, () => Promise<unknown>> = new Map(), warm: LaneWarmModules = {},
  loadNotifications?: () => Promise<{ notificationView: import("./read-model/model-replica.js").NotificationView }>): void {
  if (isMainThread || parentPort === null) return;
  const port = parentPort;
  const data: unknown = workerData;
  const { start, activity } = LaneDataSchema.parse(data);
  if (ReadLaneStartSchema.safeParse(start).data?.lane === "model") {
    mark("lane-load-start"); noteLaneActivity(activity, "loading model-lane.js");
    void Promise.all([import("./read-model/model-lane.js"), loadNotifications?.()]).then(([lane, views]) => { mark("open-start"); lane.runModelLane(port, data, views?.notificationView); mark("opened"); });
  } else runReadLane(port, data, readModules, warm);
}
