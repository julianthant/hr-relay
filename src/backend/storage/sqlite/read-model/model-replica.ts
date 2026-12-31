import { runClaim } from "../../../../models/run/record.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { CHANGE_LOG_PAGE_ENTRIES } from "../authority-change-admission.js";
import type { AuthorityDatabase } from "../authority-database.js";
import { AuthoritySnapshotChangedError } from "../authority-errors.js";
import { createModelBodyCache } from "./body-cache.js";
import { readColdModelPage, readModelChanges, startColdModel, type ModelEntities } from "./model-entities.js";
import { applyPublications, ModelReadCancelled, type Publication } from "./model-publication.js";
import type { ModelFrame, ModelRequest, ViewKey } from "./model-protocol.js";
import { activeRun, renderView, sourcePosition, type NotificationView, type QueueView, type SourcePosition, type ViewHost } from "./model-views.js";
import { addActiveViews, discardView, invalidateObservedViews, invalidateRuns, nextViews, trackOpens } from "./model-invalidation.js";
import { refusalCauseOf, type RefusalCause } from "./refusal-cause.js";
import type { RunView } from "./run-views.js";

const REBUILD_DEADLINE_MS = 120_000;
const REBUILD_EXPIRED: RefusalCause = { detail: "rebuild-deadline-exceeded" };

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

export interface Replica extends ViewHost {
  readonly repin: Set<ViewKey>;
  readonly fresh: Set<ViewKey>;
  yielding: boolean;
  through?: number;
  facts?: string;
  readonly emit: (frame: ModelFrame) => void;
  readonly observed: Set<ViewKey>;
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
  if (message.kind === "model-open" && message.facts !== undefined && message.facts !== replica.facts) {
    replica.runView?.updateFacts?.(message.facts);
    replica.facts = message.facts;
    invalidateRuns(replica);
  }
  trackOpens(replica, message);
}

function publishViews(replica: Replica, model: ModelEntities, seq: number): void {
  const { dirty, bodies, observed } = replica;
  const outcomes = new Map<ViewKey, Publication>();
  const { alone, now, later } = nextViews(replica, model);
  const removed = new Set(later), retry = new Set(later);
  replica.yielding = false;
  for (const key of now) {
    if (replica.closing?.()) throw new ModelReadCancelled("model-lane-closing");
    const released = discardView(replica, model, key);
    const item = released ? undefined : renderView(replica, model, key, { seq, last: key === now.at(-1) });
    if (item !== undefined) {
      outcomes.set(key, item);
      if (replica.fresh.delete(key)) replica.yielding = alone;
    } else removed.add(key);
    if (item === undefined && !released) retry.add(key);
  }
  const { failed, views } = applyPublications(bodies, removed, outcomes, key => activeRun(model, key));
  for (const { key } of failed) replica.opened.delete(key);
  for (const key of removed) {
    observed.delete(key);
    replica.reads.delete(key);
  }
  replica.repin.clear();
  for (const { key } of views) observed.add(key);
  dirty.clear();
  replica.releasing.clear();
  for (const key of retry) dirty.add(key);
  if (rebuildExpired(replica)) {
    invalidate(replica, REBUILD_EXPIRED);
    return;
  }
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
      if (changed.rows.has(id) && runClaim(entity.run) !== undefined) addActiveViews(dirty, id);
    }
    model.globals = changed.globals;
  }
  const seq = entries.at(-1)?.seq ?? after.seq;
  replica.cursor = { ...current, seq };
  if (seq < current.seq) return true;
  const publish = () => publishCurrent(replica, model, seq, after.seq);
  return replica.runView?.withSnapshot === undefined ? publish() : replica.runView.withSnapshot(publish, dirty, replica.repin);
}

function publishCurrent(replica: Replica, model: ModelEntities, seq: number, previous: number): boolean {
  const { dirty } = replica;
  const through = replica.runView?.highWaterMark();
  if (through !== undefined && through !== replica.through) {
    replica.through = through;
    invalidateRuns(replica);
  }
  if (dirty.size > 0 || replica.repin.size > 0 || seq !== previous || replica.rebuildStartedAt !== undefined) publishViews(replica, model, seq);
  return dirty.size > 0;
}

function resetScan(replica: Replica): void {
  replica.entities = undefined;
  replica.cursor = undefined;
  replica.offset = undefined;
  replica.bodies.clear();
  replica.observed.clear();
  replica.reads.clear();
  replica.repin.clear();
  replica.dirty.clear();
  replica.releasing.clear();
}

function invalidate(replica: Replica, cause?: RefusalCause): boolean {
  const degraded = cause !== undefined;
  resetScan(replica);
  replica.degraded = degraded;
  replica.rebuildStartedAt = degraded ? undefined : replica.clock.monotonicMs();
  replica.emit(degraded ? { state: "degraded", cause } : { state: "rebuilding" });
  return !degraded;
}

function rebuildExpired(replica: Replica): boolean {
  return replica.rebuildStartedAt !== undefined && replica.clock.monotonicMs() - replica.rebuildStartedAt >= REBUILD_DEADLINE_MS;
}

function recover(replica: Replica, error: unknown): boolean {
  const expired = rebuildExpired(replica);
  if (error instanceof AuthoritySnapshotChangedError && !expired) return true;
  if (replica.rebuildStartedAt === undefined) return invalidate(replica);
  if (!(error instanceof ModelSourceMovedError)) return invalidate(replica, refusalCauseOf(error));
  if (expired) return invalidate(replica, REBUILD_EXPIRED);
  resetScan(replica);
  return true;
}

function step(replica: Replica): boolean {
  if (replica.degraded) return false;
  if (rebuildExpired(replica)) return invalidate(replica, REBUILD_EXPIRED);
  const { entities, cursor, offset } = replica;
  try { return offset !== undefined || entities === undefined || cursor === undefined ? coldLoad(replica) : follow(replica, entities, cursor); }
  catch (error) { return !(error instanceof ModelReadCancelled) && recover(replica, error); }
}

export function createModelReplica(input: { readonly database: AuthorityDatabase; readonly history: AuthorityDatabase; readonly emit: Replica["emit"];
  readonly runView?: RunView | undefined;
  readonly closing?: Replica["closing"]; readonly activity?: Replica["activity"]; readonly queueView?: QueueView;
  readonly notifications?: NotificationView | undefined; readonly limit?: number | undefined; readonly clock?: Replica["clock"] }) {
  const clock = input.clock ?? systemClock;
  const replica: Replica = { closing: input.closing, activity: input.activity, notifications: input.notifications, queueView: input.queueView,
    database: input.database, history: input.history, emit: input.emit, bodies: createModelBodyCache(input.limit), clock,
    runView: input.runView, reads: new Map(), repin: new Set(), fresh: new Set(), yielding: false,
    observed: new Set(), opened: new Map(), dirty: new Set(), releasing: new Set(), entities: undefined, cursor: undefined, offset: undefined, degraded: false,
    acknowledged: 0, rebuildStartedAt: clock.monotonicMs() };
  return { request: (message: ModelRequest) => request(replica, message), step: () => step(replica) };
}
