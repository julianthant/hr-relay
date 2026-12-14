import { runClaim } from "../../../../models/run/record.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { CHANGE_LOG_PAGE_ENTRIES } from "../authority-change-admission.js";
import type { AuthorityDatabase } from "../authority-database.js";
import { AuthoritySnapshotChangedError } from "../authority-errors.js";
import { createModelBodyCache } from "./body-cache.js";
import { readColdModelPage, readModelChanges, startColdModel, type ModelEntities } from "./model-entities.js";
import { applyPublications, ModelReadCancelled, type Publication } from "./model-publication.js";
import { queueChanges, queueInvalidated } from "./queue-dependencies.js";
import type { ModelFrame, ModelRequest, ViewKey } from "./model-protocol.js";
import { activeRun, notificationKey, renderView, runKey, sourcePosition, type NotificationView, type QueueView, type SourcePosition, type ViewHost } from "./model-views.js";

const REBUILD_DEADLINE_MS = 120_000;

class ModelSourceMovedError extends Error {}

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

function invalidated(key: ViewKey, changed: ReturnType<typeof readModelChanges>, keys: Set<string>, replica: Replica): boolean {
  const { tables } = changed;
  if (key === "lifecycle") return changed.changed.size > 0 || tables.has("auth_leases") || tables.has("worker_pools") || tables.has("worker_slots") || tables.has("run_batches");
  if (key.startsWith("startup:")) return changed.changed.size > 0;
  const id = runKey(key);
  if (id !== undefined) return changed.changed.has(id);
  return queueInvalidated(key, keys, replica.dependencies.get(key));
}

interface Replica extends ViewHost {
  readonly emit: (frame: ModelFrame) => void;
  readonly observed: Set<ViewKey>;
  readonly dirty: Set<ViewKey>;
  entities: ModelEntities | undefined;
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

function discardedOnRelease(replica: Replica, key: ViewKey): boolean {
  if (replica.opened.has(key)) return false;
  return key.startsWith("startup:") || key.startsWith("notification-publication:") || (replica.releasing.has(key) && !replica.observed.has(key));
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

function invalidateObservedViews(replica: Replica, model: ModelEntities, changed: ReturnType<typeof readModelChanges>, keys: Set<string>): void {
  const { notifications, observed, dirty } = replica;
  const noticesChanged = notifications?.update(model, changed);
  for (const key of observed) {
    if (!(notificationKey(key) ? noticesChanged === true : invalidated(key, changed, keys, replica))) continue;
    replica.releasing.delete(key);
    dirty.add(key);
  }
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
    invalidateObservedViews(replica, model, changed, queueChanges(model, changed, entries));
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
  catch (error) { return !(error instanceof ModelReadCancelled) && recover(replica, error); }
}

export function createModelReplica(input: { readonly database: AuthorityDatabase; readonly history: AuthorityDatabase; readonly emit: Replica["emit"];
  readonly closing?: Replica["closing"]; readonly activity?: Replica["activity"]; readonly queueView?: QueueView;
  readonly notifications?: NotificationView | undefined; readonly limit?: number | undefined; readonly clock?: Replica["clock"] }) {
  const clock = input.clock ?? systemClock;
  const replica: Replica = { closing: input.closing, activity: input.activity, notifications: input.notifications, queueView: input.queueView,
    database: input.database, history: input.history, emit: input.emit, bodies: createModelBodyCache(input.limit), clock,
    dependencies: new Map(), observed: new Set(), opened: new Map(), dirty: new Set(), releasing: new Set(), entities: undefined, cursor: undefined, offset: undefined, degraded: false,
    acknowledged: 0, rebuildStartedAt: clock.monotonicMs() };
  return { request: (message: ModelRequest) => request(replica, message), step: () => step(replica) };
}
