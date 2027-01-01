import { runClaim, type RunRecord } from "../../../../models/run/record.js";
import type { Clock } from "../../../../rules/time/clock.js";
import type { AuthorityDatabase } from "../authority-database.js";
import type { createModelBodyCache } from "./body-cache.js";
import { lifecycleFacts, type ModelEntities, type readModelChanges } from "./model-entities.js";
import { ModelReadCancelled, publication, renderPublication, type Publication } from "./model-publication.js";
import type { NotificationKey, QueueInput, ViewBody, ViewKey } from "./model-protocol.js";
import { notificationKey, runKey } from "./model-invalidation.js";
import { observeView, type ViewReads } from "./recorded-reads.js";
import { renderRun, type RunView } from "./run-views.js";

const STARTUP_PAGE_SIZE = 25;
const HISTORY_MOVED = Symbol("dashboard-model-history-source-moved");

export function sourcePosition(database: AuthorityDatabase) {
  const { authorityGeneration } = database.getMeta();
  const { changeLogSeq: seq, schemaCookie } = database.changes.capturedChangeKey();
  return { authorityGeneration, schemaCookie, seq };
}

export type SourcePosition = ReturnType<typeof sourcePosition>;

export interface ViewHost {
  readonly runView?: RunView | undefined;
  readonly reads: Map<ViewKey, ViewReads>;
  readonly dirty: Set<ViewKey>;
  readonly queueView?: QueueView | undefined;
  queue?: QueueInput;
  readonly closing: (() => boolean) | undefined;
  readonly activity: ((phase: string) => void) | undefined;
  readonly notifications: NotificationView | undefined;
  readonly database: AuthorityDatabase;
  readonly history: AuthorityDatabase;
  readonly bodies: ReturnType<typeof createModelBodyCache<ViewBody & { bodySeq: number }>>;
  readonly opened: Map<ViewKey, Set<number>>;
  readonly releasing: Set<ViewKey>;
  readonly clock: Pick<Clock, "monotonicMs">;
  cursor: SourcePosition | undefined;
}

function currentHistoryView<Value>(replica: ViewHost, read: () => Value): Value | typeof HISTORY_MOVED {
  return replica.history.withAuthorityReadSnapshot(() => sourcePosition(replica.database).seq === replica.cursor?.seq ? read() : HISTORY_MOVED);
}

function notificationRead(replica: ViewHost, key: NotificationKey, counts: string) {
  const start = replica.clock.monotonicMs();
  let checks = 0;
  const phase = (name: string) => {
    const elapsed = Math.round(replica.clock.monotonicMs() - start);
    replica.activity?.(`${key.split(":", 1)[0]} ${name} ${elapsed} ms ${checks} checks${counts}`);
  };
  phase("snapshot");
  return { key, phase, checkClosing() {
    checks++;
    if (replica.closing?.()) throw new ModelReadCancelled("model-lane-closing");
  } };
}

const startupPages = new WeakMap<ModelEntities, {
  seq: number;
  offset: number;
  rows: Iterator<{ run: RunRecord }>;
}>();

function startupResult(runs: readonly RunRecord[], offset: number, total?: number) {
  const end = offset + runs.length;
  return { runs, next: runs.length < STARTUP_PAGE_SIZE || end === total ? null : end };
}

function startupPage({ database, history, cursor }: ViewHost, entities: ModelEntities, offset: number) {
  if (database !== history) {
    const runs = history.authority.runs.listPage({ offset, limit: STARTUP_PAGE_SIZE });
    return startupResult(runs, offset);
  }
  if (cursor === undefined) throw new Error("dashboard-model-position-unavailable");
  const held = startupPages.get(entities);
  const resume = held?.seq === cursor.seq && held.offset === offset;
  const rows = resume ? held.rows : entities.runs.values();
  const end = Math.min(offset + STARTUP_PAGE_SIZE, entities.runs.size);
  const runs = [];
  for (let index = resume ? offset : 0; index < end; index++) {
    const row = rows.next();
    if (row.done) throw new Error("dashboard-model-startup-page-incomplete");
    if (index >= offset) runs.push(row.value.run);
  }
  const page = startupResult(runs, offset, entities.runs.size);
  if (page.next === null) startupPages.delete(entities);
  else startupPages.set(entities, { seq: cursor.seq, offset: page.next, rows });
  return page;
}

function modelView(replica: ViewHost, entities: ModelEntities, key: ViewKey, { counts, checkClosing }: { counts: string; checkClosing: () => void }) {
  if (notificationKey(key)) {
    const view = replica.notifications;
    if (view === undefined) throw new Error("notification-view-unregistered");
    const read = notificationRead(replica, key, counts);
    return view.render(entities, replica.database, replica.history, read);
  }
  if (key === "lifecycle") return lifecycleFacts(entities, replica.database.authority, checkClosing);
  if (key.startsWith("startup:")) return startupPage(replica, entities, Number(key.slice("startup:".length)));
  const id = runKey(key);
  if (id !== undefined) return renderRun(replica, entities, key, id);
  throw new Error("dashboard-model-view-unknown");
}

export type QueueView = (input: { entities: ModelEntities; key: string; seq: number; queue?: QueueInput }) => {
  value: unknown; builtAt?: number; validUntil?: number; partial?: boolean;
};

export interface NotificationView {
  prepareSources?(entities: ModelEntities, database: AuthorityDatabase): void;
  render(entities: ModelEntities, native: AuthorityDatabase, history: AuthorityDatabase,
    read: { key: NotificationKey; phase(this: void, name: string): void; checkClosing(this: void): void }): unknown;
  update(entities: ModelEntities, changed: ReturnType<typeof readModelChanges>): void;
}

function recordedBody(replica: ViewHost, model: ModelEntities, key: ViewKey, render: Parameters<typeof renderPublication>[1]) {
  return renderPublication(key, () => {
    if (key === "notifications") replica.notifications?.prepareSources?.(model, replica.database);
    const { reads, value } = observeView(key === "lifecycle" ? { database: replica.database, history: replica.database } : replica, render);
    replica.reads.set(key, reads);
    return value;
  });
}

function queueBody(replica: ViewHost, entities: ModelEntities, key: ViewKey, pinned: boolean): Publication | undefined {
  const { queueView, cursor, queue } = replica;
  if (cursor === undefined) throw new Error("dashboard-model-position-unavailable");
  const result = currentHistoryView(replica, () => recordedBody(replica, entities, key, () => {
    if (queueView === undefined) throw new Error("dashboard-queue-view-unregistered");
    const { value, builtAt, validUntil, partial } = queueView({ entities, key, seq: cursor.seq, ...(queue === undefined ? {} : { queue }) });
    return { key, pinned, body: JSON.stringify(value), bodySeq: cursor.seq, processRevision: queue?.revision ?? 0, builtAt, validUntil, partial };
  }));
  return result === HISTORY_MOVED ? undefined : result;
}

export function activeRun(model: ModelEntities, key: ViewKey) {
  const id = runKey(key);
  const run = id === undefined ? undefined : model.runs.get(id)?.run;
  return run !== undefined && runClaim(run) !== undefined;
}

function renderModelView(replica: ViewHost, model: ModelEntities, frame: { key: ViewKey; pinned: boolean; bodySeq: number }, { counts, last }: { counts: string; last: boolean }) {
  const { key } = frame;
  const kind = key.split(":", 1)[0];
  replica.activity?.(`synchronous render ${kind}`);
  const checkClosing = () => {
    if (!last && replica.closing?.()) throw new ModelReadCancelled("model-lane-closing");
  };
  const view = modelView(replica, model, key, { counts, checkClosing });
  replica.activity?.(`serialize ${kind}`);
  checkClosing();
  try { return { ...frame, body: JSON.stringify(view) }; }
  finally { replica.activity?.(`finish ${kind} snapshot`); }
}

export function renderView(replica: ViewHost, model: ModelEntities, key: ViewKey, { seq, last }: { seq: number; last: boolean }): Publication | undefined {
  const pinned = replica.opened.has(key) || activeRun(model, key);
  if (replica.releasing.has(key) || (runKey(key) !== undefined && !replica.dirty.has(key))) {
    const held = replica.bodies.get(key);
    if (held !== undefined) return publication({ ...held, pinned });
  }
  if (key.startsWith("queue-day:")) return queueBody(replica, model, key, pinned);
  const counts = replica.activity && notificationKey(key) ? ` (${model.globals.notices.length} notices, ${model.runs.size} runs)` : "";
  const render = () => recordedBody(replica, model, key, () => renderModelView(replica, model, { key, pinned, bodySeq: seq }, { counts, last }));
  if (key === "lifecycle") return replica.database.withAuthorityReadSnapshot(() =>
    sourcePosition(replica.database).seq === replica.cursor?.seq ? render() : undefined);
  if (notificationKey(key)) {
    const kind = key.split(":", 1)[0];
    replica.activity?.(`${kind} native snapshot`);
    return historyResult(replica.database.withAuthorityReadSnapshot(() => {
      if (replica.closing?.()) throw new ModelReadCancelled("model-lane-closing");
      replica.activity?.(`${kind} history snapshot`);
      return currentHistoryView(replica, render);
    }));
  }
  return historyResult(currentHistoryView(replica, render));
}

function historyResult(result: Publication | typeof HISTORY_MOVED): Publication | undefined {
  return result === HISTORY_MOVED ? undefined : result;
}
