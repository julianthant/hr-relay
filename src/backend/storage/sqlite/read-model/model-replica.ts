import { runClaim } from "../../../../models/run/record.js";
import { systemClock, type Clock } from "../../../../rules/time/clock.js";
import { CHANGE_LOG_PAGE_ENTRIES } from "../authority-change-admission.js";
import type { AuthorityDatabase } from "../authority-database.js";
import { AuthoritySnapshotChangedError } from "../authority-errors.js";
import { createModelBodyCache } from "./body-cache.js";
import { readColdModelPage, readModelChanges, runEvidence, startColdModel, type ModelEntities } from "./model-entities.js";
import { applyPublications, publication, renderPublication, type Publication } from "./model-publication.js";
import { queueChanges, queueInvalidated } from "./queue-dependencies.js";
import type { ModelFrame, ModelRequest, QueueInput, ViewBody, ViewKey } from "./model-protocol.js";

const STARTUP_PAGE_SIZE = 25;
const REBUILD_DEADLINE_MS = 120_000;

function sourcePosition(database: AuthorityDatabase) {
  const { authorityGeneration } = database.getMeta();
  const { changeLogSeq: seq, schemaCookie } = database.changes.capturedChangeKey();
  return { authorityGeneration, schemaCookie, seq };
}

type SourcePosition = ReturnType<typeof sourcePosition>;
class ModelSourceMovedError extends Error {}
const HISTORY_MOVED = Symbol("dashboard-model-history-source-moved");

function pageAfter(database: AuthorityDatabase, cursor: SourcePosition) {
  const current = sourcePosition(database);
  if (current.schemaCookie !== cursor.schemaCookie || current.authorityGeneration < cursor.authorityGeneration || current.seq < cursor.seq
    || (current.seq === cursor.seq && current.authorityGeneration !== cursor.authorityGeneration)) {
    throw new ModelSourceMovedError("dashboard-model-authority-reset");
  }
  const entries = database.changes.readChangePage(cursor.seq);
  if (entries.length !== Math.min(current.seq - cursor.seq, CHANGE_LOG_PAGE_ENTRIES)
    || entries.some((entry, index) => entry.seq !== cursor.seq + index + 1)) throw new ModelSourceMovedError("dashboard-model-change-log-gap");
  return { current, entries };
}

function runKey(key: ViewKey): string | undefined {
  return key.startsWith("run-detail:") || key.startsWith("run-panel:") ? key.slice(key.indexOf(":") + 1) : undefined;
}

function currentHistoryView<Value>(replica: Replica, read: () => Value): Value | typeof HISTORY_MOVED {
  return replica.history.withAuthorityReadSnapshot(() => sourcePosition(replica.database).seq === replica.cursor?.seq ? read() : HISTORY_MOVED);
}

function modelView(replica: Replica, entities: ModelEntities, key: ViewKey) {
  if (key === "notifications") return { notices: entities.globals.notices, health: entities.globals.health };
  if (key === "lifecycle") return { ...entities.globals, notices: undefined, health: undefined,
    runs: [...entities.runs.values()].filter(({ run }) => run.lifecycle.state !== "terminal").map(({ run }) => run.envelope.runId) };
  if (key.startsWith("startup:")) {
    const offset = Number(key.slice("startup:".length));
    const runs = replica.database === replica.history
      ? [...entities.runs.values()].slice(offset, offset + STARTUP_PAGE_SIZE).map(row => row.run)
      : replica.history.authority.runs.listPage({ offset, limit: STARTUP_PAGE_SIZE });
    return { runs, next: runs.length < STARTUP_PAGE_SIZE ? null : offset + STARTUP_PAGE_SIZE };
  }
  const id = runKey(key);
  if (id !== undefined) {
    if (!entities.archived.has(id)) return entities.runs.get(id) ?? null;
    const run = replica.history.authority.runs.get(id);
    if (run === undefined) throw new Error("dashboard-model-history-run-unavailable");
    return runEvidence(replica.history.authority, run);
  }
  throw new Error("dashboard-model-view-unknown");
}

export type QueueView = (input: { entities: ModelEntities; key: string; seq: number; queue?: QueueInput; dependencies?: Set<string> }) => {
  value: unknown; builtAt?: number; validUntil?: number; partial?: boolean;
};

function queueBody(replica: Replica, entities: ModelEntities, key: ViewKey, pinned: boolean): Publication | undefined {
  const { queueView, cursor, queue } = replica;
  if (cursor === undefined) throw new Error("dashboard-model-position-unavailable");
  const result = currentHistoryView(replica, () => renderPublication(key, () => {
    if (queueView === undefined) throw new Error("dashboard-queue-view-unregistered");
    const dependencies = new Set<string>();
    const { value, builtAt, validUntil, partial } = queueView({ entities, key, seq: cursor.seq, dependencies, ...(queue === undefined ? {} : { queue }) });
    replica.dependencies.set(key, dependencies);
    return { key, pinned, body: JSON.stringify(value), bodySeq: cursor.seq, processRevision: queue?.revision ?? 0, builtAt, validUntil, partial };
  }));
  return result === HISTORY_MOVED ? undefined : result;
}

function invalidated(key: ViewKey, changed: ReturnType<typeof readModelChanges>, keys: Set<string>, replica: Replica): boolean {
  const { tables } = changed;
  if (key === "notifications") return tables.has("notifications") || tables.has("notification_states");
  if (key === "lifecycle") return changed.changed.size > 0 || tables.has("auth_leases") || tables.has("worker_pools") || tables.has("worker_slots") || tables.has("run_batches");
  if (key.startsWith("startup:")) return changed.changed.size > 0;
  const id = runKey(key);
  if (id !== undefined) return changed.changed.has(id);
  return queueInvalidated(key, keys, replica.dependencies.get(key));
}

interface Replica {
  readonly queueView?: QueueView | undefined;
  queue?: QueueInput;
  readonly database: AuthorityDatabase;
  readonly history: AuthorityDatabase;
  readonly emit: (frame: ModelFrame) => void;
  readonly bodies: ReturnType<typeof createModelBodyCache<ViewBody & { bodySeq: number }>>;
  readonly dependencies: Map<ViewKey, Set<string>>;
  readonly observed: Set<ViewKey>;
  readonly opened: Map<ViewKey, Set<number>>;
  readonly dirty: Set<ViewKey>;
  readonly releasing: Set<ViewKey>;
  readonly clock: Pick<Clock, "monotonicMs">;
  entities: ModelEntities | undefined;
  cursor: SourcePosition | undefined;
  offset: number | undefined;
  degraded: boolean;
  acknowledged: number;
  rebuildStartedAt: number | undefined;
}

function request(replica: Replica, message: ModelRequest): void {
  if (message.kind === "model-touch") return void replica.bodies.get(message.key);
  replica.acknowledged = message.request;
  if (message.kind === "model-tick") return;
  if (message.kind === "model-open" && message.queue !== undefined && message.queue.revision !== replica.queue?.revision) {
    replica.queue = message.queue;
    replica.releasing.clear();
    for (const view of replica.observed) if (view.startsWith("queue-day:")) replica.dirty.add(view);
  }
  updatePins(replica, message);
}

function updatePins(replica: Replica, message: Extract<ModelRequest, { kind: "model-open" | "model-release" }>) {
  const { key } = message;
  const opens = replica.opened.get(key) ?? new Set<number>();
  if (message.kind === "model-open") {
    opens.add(message.reopen ?? message.request);
    replica.opened.set(key, opens);
    replica.releasing.delete(key);
  } else {
    if (!opens.delete(message.openId)) return;
    if (opens.size === 0) replica.opened.delete(key);
    if (key.startsWith("queue-day:") && !replica.dirty.has(key)) replica.releasing.add(key);
  }
  replica.dirty.add(key);
}

function addActiveViews(dirty: Set<ViewKey>, id: string): void {
  dirty.add(`run-detail:${id}`);
  dirty.add(`run-panel:${id}`);
}

function activeRun(model: ModelEntities, key: ViewKey) {
  const id = runKey(key);
  const run = id === undefined ? undefined : model.runs.get(id)?.run;
  return run !== undefined && runClaim(run) !== undefined;
}

function renderView(replica: Replica, model: ModelEntities, key: ViewKey, seq: number): Publication | undefined {
  const pinned = replica.opened.has(key) || activeRun(model, key);
  if (replica.releasing.has(key)) {
    const held = replica.bodies.get(key);
    if (held !== undefined) return publication({ ...held, pinned });
  }
  if (key.startsWith("queue-day:")) return queueBody(replica, model, key, pinned);
  const render = () => renderPublication(key, () => ({ key, pinned, bodySeq: seq, body: JSON.stringify(modelView(replica, model, key)) }));
  const id = runKey(key);
  const history = id === undefined ? key.startsWith("startup:") && replica.database !== replica.history : model.archived.has(id);
  const result = history ? currentHistoryView(replica, render) : render();
  return result === HISTORY_MOVED ? undefined : result;
}

function discardedOnRelease(replica: Replica, key: ViewKey): boolean {
  if (replica.opened.has(key)) return false;
  return key.startsWith("startup:") || (replica.releasing.has(key) && !replica.observed.has(key));
}

function publishViews(replica: Replica, model: ModelEntities, seq: number): void {
  const { dirty, bodies, observed } = replica;
  const outcomes = new Map<ViewKey, Publication>();
  const removed = new Set<ViewKey>(), retry = new Set<ViewKey>();
  for (const key of dirty) {
    const released = discardedOnRelease(replica, key);
    const item = released ? undefined : renderView(replica, model, key, seq);
    if (item !== undefined) outcomes.set(key, item);
    else removed.add(key);
    if (item === undefined && !released) retry.add(key);
  }
  const { failed, views } = applyPublications(bodies, removed, outcomes, key => activeRun(model, key));
  for (const { key } of failed) replica.opened.delete(key);
  for (const key of removed) observed.delete(key);
  for (const key of removed) replica.dependencies.delete(key);
  for (const { key } of views) observed.add(key);
  dirty.clear();
  replica.releasing.clear();
  for (const key of retry) dirty.add(key);
  if (rebuildExpired(replica)) { invalidate(replica, true); return; }
  replica.emit({ state: "live", seq, views, removed: [...removed], ...(failed.length === 0 ? {} : { failed }), acknowledged: replica.acknowledged });
  replica.rebuildStartedAt = undefined;
}

function coldLoad(replica: Replica): boolean {
  const { database, offset = 0 } = replica;
  const cold = database.withAuthorityReadSnapshot(() => {
    const baseline = replica.cursor ?? sourcePosition(database);
    if (offset > 0 && !database.changes.readChangeInterval(baseline.seq, ["runs"]).clear) throw new ModelSourceMovedError("dashboard-model-cold-scan-moved");
    const page = readColdModelPage(database, replica.history, offset);
    return { baseline, page, model: replica.entities ?? startColdModel(database) };
  });
  for (const entity of cold.page.rows) {
    const id = entity.run.envelope.runId;
    cold.model.runs.set(id, entity);
    if (runClaim(entity.run) !== undefined) addActiveViews(replica.dirty, id);
  }
  for (const { runId, ...summary } of cold.page.archive) cold.model.archived.set(runId, summary);
  replica.entities = cold.model;
  replica.cursor = cold.baseline;
  replica.offset = cold.page.next;
  if (replica.offset === undefined) {
    for (const key of replica.opened.keys()) replica.dirty.add(key);
    replica.dirty.add("lifecycle");
    replica.dirty.add("notifications");
  }
  return true;
}

function follow(replica: Replica, model: ModelEntities, after: SourcePosition): boolean {
  const { database, dirty, observed } = replica;
  const page = database.withAuthorityReadSnapshot(() => {
    const { current, entries } = pageAfter(database, after);
    return { current, entries, changed: entries.length === 0 ? undefined : readModelChanges(database, model, entries) };
  });
  const { current, changed, entries } = page;
  if (changed !== undefined) {
    const keys = queueChanges(model, changed, entries);
    for (const key of observed) {
      if (!invalidated(key, changed, keys, replica)) continue;
      replica.releasing.delete(key);
      dirty.add(key);
    }
    for (const [id, entity] of changed.changed) {
      if (entity === undefined) {
        model.runs.delete(id);
        continue;
      }
      model.runs.set(id, entity);
      if (runClaim(entity.run) !== undefined) addActiveViews(dirty, id);
    }
    model.globals = changed.globals;
    model.admission = changed.admission;
  }
  const seq = entries.at(-1)?.seq ?? after.seq;
  replica.cursor = { ...current, seq };
  if (seq < current.seq) return true;
  if (dirty.size > 0 || seq !== after.seq || replica.rebuildStartedAt !== undefined) publishViews(replica, model, seq);
  return dirty.size > 0;
}

function resetScan(replica: Replica): void {
  replica.entities = undefined;
  replica.cursor = undefined;
  replica.offset = undefined;
  replica.bodies.clear();
  replica.observed.clear();
  replica.dependencies.clear();
  replica.dirty.clear();
  replica.releasing.clear();
}

function invalidate(replica: Replica, degraded: boolean): boolean {
  resetScan(replica);
  replica.degraded = degraded;
  replica.rebuildStartedAt = degraded ? undefined : replica.clock.monotonicMs();
  replica.emit({ state: degraded ? "degraded" : "rebuilding" });
  return !degraded;
}

function rebuildExpired(replica: Replica): boolean {
  return replica.rebuildStartedAt !== undefined && replica.clock.monotonicMs() - replica.rebuildStartedAt >= REBUILD_DEADLINE_MS;
}

function recover(replica: Replica, error: unknown): boolean {
  const expired = rebuildExpired(replica);
  if (error instanceof AuthoritySnapshotChangedError && !expired) return true;
  if (replica.rebuildStartedAt === undefined) return invalidate(replica, false);
  if (!(error instanceof ModelSourceMovedError) || expired) return invalidate(replica, true);
  resetScan(replica);
  return true;
}

function step(replica: Replica): boolean {
  if (replica.degraded) return false;
  if (rebuildExpired(replica)) return invalidate(replica, true);
  const { entities, cursor, offset } = replica;
  try { return offset !== undefined || entities === undefined || cursor === undefined ? coldLoad(replica) : follow(replica, entities, cursor); }
  catch (error) { return recover(replica, error); }
}

export function createModelReplica(input: { readonly database: AuthorityDatabase; readonly history: AuthorityDatabase; readonly emit: Replica["emit"];
  readonly queueView?: QueueView; readonly limit?: number | undefined; readonly clock?: Replica["clock"] }) {
  const clock = input.clock ?? systemClock;
  const replica: Replica = { database: input.database, queueView: input.queueView, history: input.history, emit: input.emit, bodies: createModelBodyCache(input.limit), clock,
    dependencies: new Map(), observed: new Set(), opened: new Map(), dirty: new Set(), releasing: new Set(), entities: undefined, cursor: undefined, offset: undefined, degraded: false,
    acknowledged: 0, rebuildStartedAt: clock.monotonicMs() };
  return { request: (message: ModelRequest) => request(replica, message), step: () => step(replica) };
}
