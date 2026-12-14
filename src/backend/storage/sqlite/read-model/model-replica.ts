import { runClaim } from "../../../../models/run/record.js";
import { searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import { systemClock, type Clock } from "../../../../rules/time/clock.js";
import { CHANGE_LOG_PAGE_ENTRIES } from "../authority-change-admission.js";
import type { AuthorityDatabase } from "../authority-database.js";
import { AuthoritySnapshotChangedError } from "../authority-errors.js";
import { createModelBodyCache } from "./body-cache.js";
import { readColdModelPage, readModelChanges, runEvidence, startColdModel, type ModelEntities } from "./model-entities.js";
import type { ModelFrame, ModelRequest, NotificationKey, ViewBody, ViewKey } from "./model-protocol.js";

const STARTUP_PAGE_SIZE = 25;
const REBUILD_DEADLINE_MS = 120_000;

function sourcePosition(database: AuthorityDatabase) {
  const { authorityGeneration } = database.getMeta();
  const { changeLogSeq: seq, schemaCookie } = database.changes.capturedChangeKey();
  return { authorityGeneration, schemaCookie, seq };
}

type SourcePosition = ReturnType<typeof sourcePosition>;
class ModelReadCancelled extends Error {}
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

function notificationKey(key: ViewKey): key is NotificationKey {
  return key === "notifications" || key.startsWith("notification-");
}

function notificationRead(replica: Replica, entities: ModelEntities, key: NotificationKey) {
  const start = replica.clock.monotonicMs();
  let checks = 0;
  const phase = (name: string) => {
    const elapsed = Math.round(replica.clock.monotonicMs() - start);
    replica.activity?.(`${key.split(":", 1)[0]} ${name} ${elapsed} ms ${checks} checks (${entities.globals.notices.length} notices, ${entities.runs.size} runs)`);
  };
  phase("snapshot");
  return { key, phase, checkClosing() {
    checks++;
    if (replica.closing?.()) throw new ModelReadCancelled("model-lane-closing");
  } };
}

function modelView(replica: Replica, entities: ModelEntities, key: ViewKey) {
  if (notificationKey(key)) {
    const view = replica.notifications;
    if (view === undefined) throw new Error("notification-view-unregistered");
    const read = notificationRead(replica, entities, key);
    return replica.database.withAuthorityReadSnapshot(() => currentHistoryView(replica,
      () => view.render(entities, replica.database, replica.history, read)));
  }
  if (key === "lifecycle") return { ...entities.globals, notices: undefined, health: undefined,
    runs: [...entities.runs.values()].filter(({ run }) => run.lifecycle.state !== "terminal").map(({ run }) => run.envelope.runId) };
  if (key.startsWith("startup:")) {
    const offset = Number(key.slice("startup:".length));
    const runs = replica.database === replica.history
      ? [...entities.runs.values()].slice(offset, offset + STARTUP_PAGE_SIZE).map(row => row.run)
      : currentHistoryView(replica, () => replica.history.authority.runs.listPage({ offset, limit: STARTUP_PAGE_SIZE }));
    if (runs === HISTORY_MOVED) return HISTORY_MOVED;
    return { runs, next: runs.length < STARTUP_PAGE_SIZE ? null : offset + STARTUP_PAGE_SIZE };
  }
  const id = runKey(key);
  if (id !== undefined) {
    if (!entities.archived.has(id)) return entities.runs.get(id) ?? null;
    return currentHistoryView(replica, () => {
      const run = replica.history.authority.runs.get(id);
      if (run === undefined) throw new Error("dashboard-model-history-run-unavailable");
      return runEvidence(replica.history.authority, run);
    });
  }
  const day = key.slice("queue-day:".length);
  const matches = (at: string) => searchPartitionDay(new Date(at)) === day;
  return [...[...entities.runs.values()].filter(({ run }) => matches(run.envelope.enqueuedAt))
    .map(({ run }) => ({ runId: run.envelope.runId, revision: run.version })),
  ...[...entities.archived].filter(([, run]) => matches(run.enqueuedAt)).map(([runId, run]) => ({ runId, revision: run.version }))];
}

export interface NotificationView {
  render(entities: ModelEntities, native: AuthorityDatabase, history: AuthorityDatabase,
    read: { key: NotificationKey; phase(this: void, name: string): void; checkClosing(this: void): void }): unknown;
  update(entities: ModelEntities, changed: ReturnType<typeof readModelChanges>): boolean;
}

function invalidated(key: ViewKey, changed: ReturnType<typeof readModelChanges>, entities: ModelEntities): boolean {
  const { tables } = changed;
  if (key === "lifecycle") return changed.changed.size > 0 || tables.has("auth_leases") || tables.has("worker_pools") || tables.has("worker_slots") || tables.has("run_batches");
  if (key.startsWith("startup:")) return changed.changed.size > 0;
  const id = runKey(key);
  if (id !== undefined) return changed.changed.has(id);
  const day = key.slice("queue-day:".length);
  for (const [runId, next] of changed.changed) {
    const previous = entities.runs.get(runId);
    if ([previous, next].some(entity => entity !== undefined && searchPartitionDay(new Date(entity.run.envelope.enqueuedAt)) === day)) return true;
  }
  return tables.has("worker_slots") || tables.has("worker_pools") || tables.has("run_batches") || tables.has("auth_leases");
}

interface Replica {
  readonly closing: (() => boolean) | undefined;
  readonly activity: ((phase: string) => void) | undefined;
  readonly notifications: NotificationView | undefined;
  readonly database: AuthorityDatabase;
  readonly history: AuthorityDatabase;
  readonly emit: (frame: ModelFrame) => void;
  readonly bodies: ReturnType<typeof createModelBodyCache<ViewBody>>;
  readonly observed: Set<ViewKey>;
  readonly opened: Map<ViewKey, number>;
  readonly dirty: Set<ViewKey>;
  readonly clock: Pick<Clock, "monotonicMs">;
  entities: ModelEntities | undefined;
  cursor: SourcePosition | undefined;
  offset: number | undefined;
  degraded: boolean;
  acknowledged: number;
  rebuildStartedAt: number | undefined;
}

function request(replica: Replica, message: ModelRequest): void {
  if (message.kind === "model-touch") {
    replica.bodies.get(message.key);
    return;
  }
  replica.acknowledged = message.request;
  if (message.kind === "model-tick") return;
  const { key } = message;
  const count = replica.opened.get(key) ?? 0;
  if (message.kind === "model-open") replica.opened.set(key, count + 1);
  else if (count <= 1) replica.opened.delete(key);
  else replica.opened.set(key, count - 1);
  replica.dirty.add(key);
}

function addActiveViews(dirty: Set<ViewKey>, id: string): void {
  dirty.add(`run-detail:${id}`);
  dirty.add(`run-panel:${id}`);
}

function renderView(replica: Replica, model: ModelEntities, key: ViewKey): ViewBody | undefined {
  const id = runKey(key);
  const run = id === undefined ? undefined : model.runs.get(id)?.run;
  const pinned = replica.opened.has(key) || (run !== undefined && runClaim(run) !== undefined);
  const kind = key.split(":", 1)[0];
  replica.activity?.(`synchronous render ${kind} (${model.globals.notices.length} notices, ${model.runs.size} runs)`);
  const view = modelView(replica, model, key);
  replica.activity?.(`serialize ${kind}`);
  return view === HISTORY_MOVED ? undefined : { key, pinned, body: JSON.stringify(view) };
}

function publishViews(replica: Replica, model: ModelEntities, seq: number): void {
  const { dirty, bodies, observed, opened } = replica;
  const removed = new Set<ViewKey>(), retry = new Set<ViewKey>(), rendered: ViewBody[] = [];
  for (const key of dirty) {
    const released = (key.startsWith("startup:") || key.startsWith("notification-publication:")) && !opened.has(key);
    const item = released ? undefined : renderView(replica, model, key);
    if (item !== undefined) { rendered.push(item); continue; }
    if (!released) retry.add(key);
    removed.add(key);
  }
  const evicted = bodies.apply(removed, rendered.map(value => ({ key: value.key, pinned: value.pinned, value })));
  for (const key of evicted) removed.add(key);
  for (const key of removed) observed.delete(key);
  const views = rendered.filter(({ key }) => !removed.has(key));
  for (const { key } of views) observed.add(key);
  dirty.clear();
  for (const key of retry) dirty.add(key);
  if (rebuildExpired(replica)) { invalidate(replica, true); return; }
  replica.emit({ state: "live", seq, views, removed: [...removed], acknowledged: replica.acknowledged });
  replica.rebuildStartedAt = undefined;
}

function coldLoad(replica: Replica): boolean {
  const { database, offset = 0 } = replica;
  replica.activity?.(`cold page at ${offset} with synchronous run evidence`);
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
    if (replica.notifications !== undefined) replica.dirty.add("notifications");
  }
  return true;
}

function invalidateObservedViews(replica: Replica, model: ModelEntities, changed: ReturnType<typeof readModelChanges>): void {
  const { notifications, observed, dirty } = replica;
  const noticesChanged = notifications?.update(model, changed);
  for (const key of observed) if (notificationKey(key) ? noticesChanged : invalidated(key, changed, model)) dirty.add(key);
}

function follow(replica: Replica, model: ModelEntities, after: SourcePosition): boolean {
  const { database, dirty } = replica;
  replica.activity?.("synchronous change page and evidence");
  const page = database.withAuthorityReadSnapshot(() => {
    const { current, entries } = pageAfter(database, after);
    return { current, entries, changed: entries.length === 0 ? undefined : readModelChanges(database, model, entries) };
  });
  const { current, changed, entries } = page;
  if (changed !== undefined) {
    invalidateObservedViews(replica, model, changed);
    for (const [id, entity] of changed.changed) {
      if (entity === undefined) {
        model.runs.delete(id);
        continue;
      }
      model.runs.set(id, entity);
      if (runClaim(entity.run) !== undefined) addActiveViews(dirty, id);
    }
    model.globals = changed.globals;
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
  replica.dirty.clear();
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
  catch (error) { return !(error instanceof ModelReadCancelled) && recover(replica, error); }
}

export function createModelReplica(input: { readonly database: AuthorityDatabase; readonly history: AuthorityDatabase; readonly emit: Replica["emit"];
  readonly closing?: Replica["closing"]; readonly activity?: Replica["activity"];
  readonly notifications?: NotificationView | undefined; readonly limit?: number | undefined; readonly clock?: Replica["clock"] }) {
  const clock = input.clock ?? systemClock;
  const replica: Replica = { closing: input.closing, activity: input.activity,
    notifications: input.notifications, database: input.database, history: input.history, emit: input.emit, bodies: createModelBodyCache(input.limit), clock,
    observed: new Set(), opened: new Map(), dirty: new Set(), entities: undefined, cursor: undefined, offset: undefined, degraded: false,
    acknowledged: 0, rebuildStartedAt: clock.monotonicMs() };
  return { request: (message: ModelRequest) => request(replica, message), step: () => step(replica) };
}
