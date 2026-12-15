import { runClaim } from "../../../../models/run/record.js";
import type { Clock } from "../../../../rules/time/clock.js";
import type { AuthorityDatabase } from "../authority-database.js";
import type { createModelBodyCache } from "./body-cache.js";
import { lifecycleFacts, runEvidence, type ModelEntities, type readModelChanges } from "./model-entities.js";
import { ModelReadCancelled, publication, renderPublication, type Publication } from "./model-publication.js";
import type { NotificationKey, QueueInput, ViewBody, ViewKey } from "./model-protocol.js";

const STARTUP_PAGE_SIZE = 25;
const HISTORY_MOVED = Symbol("dashboard-model-history-source-moved");

export function sourcePosition(database: AuthorityDatabase) {
  const { authorityGeneration } = database.getMeta();
  const { changeLogSeq: seq, schemaCookie } = database.changes.capturedChangeKey();
  return { authorityGeneration, schemaCookie, seq };
}

export type SourcePosition = ReturnType<typeof sourcePosition>;

export interface ViewHost {
  readonly queueView?: QueueView | undefined;
  queue?: QueueInput;
  readonly closing: (() => boolean) | undefined;
  readonly activity: ((phase: string) => void) | undefined;
  readonly notifications: NotificationView | undefined;
  readonly database: AuthorityDatabase;
  readonly history: AuthorityDatabase;
  readonly bodies: ReturnType<typeof createModelBodyCache<ViewBody & { bodySeq: number }>>;
  readonly dependencies: Map<ViewKey, Set<string>>;
  readonly opened: Map<ViewKey, Set<number>>;
  readonly releasing: Set<ViewKey>;
  readonly clock: Pick<Clock, "monotonicMs">;
  cursor: SourcePosition | undefined;
}

export function runKey(key: ViewKey): string | undefined {
  return key.startsWith("run-detail:") || key.startsWith("run-panel:") ? key.slice(key.indexOf(":") + 1) : undefined;
}

function currentHistoryView<Value>(replica: ViewHost, read: () => Value): Value | typeof HISTORY_MOVED {
  return replica.history.withAuthorityReadSnapshot(() => sourcePosition(replica.database).seq === replica.cursor?.seq ? read() : HISTORY_MOVED);
}

export function notificationKey(key: ViewKey): key is NotificationKey {
  return key === "notifications" || key.startsWith("notification-");
}

function notificationRead(replica: ViewHost, entities: ModelEntities, key: NotificationKey) {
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

function modelView(replica: ViewHost, entities: ModelEntities, key: ViewKey) {
  if (notificationKey(key)) {
    const view = replica.notifications;
    if (view === undefined) throw new Error("notification-view-unregistered");
    const read = notificationRead(replica, entities, key);
    return view.render(entities, replica.database, replica.history, read);
  }
  if (key === "lifecycle") return lifecycleFacts(entities, replica.database.authority);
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

export interface NotificationView {
  render(entities: ModelEntities, native: AuthorityDatabase, history: AuthorityDatabase,
    read: { key: NotificationKey; phase(this: void, name: string): void; checkClosing(this: void): void }): unknown;
  update(entities: ModelEntities, changed: ReturnType<typeof readModelChanges>): boolean;
}

function queueBody(replica: ViewHost, entities: ModelEntities, key: ViewKey, pinned: boolean): Publication | undefined {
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

export function activeRun(model: ModelEntities, key: ViewKey) {
  const id = runKey(key);
  const run = id === undefined ? undefined : model.runs.get(id)?.run;
  return run !== undefined && runClaim(run) !== undefined;
}

function renderModelView(replica: ViewHost, model: ModelEntities, frame: { key: ViewKey; pinned: boolean; bodySeq: number }) {
  const { key } = frame;
  const kind = key.split(":", 1)[0];
  replica.activity?.(`synchronous render ${kind} (${model.globals.notices.length} notices, ${model.runs.size} runs)`);
  const view = modelView(replica, model, key);
  replica.activity?.(`serialize ${kind}`);
  return { ...frame, body: JSON.stringify(view) };
}

export function renderView(replica: ViewHost, model: ModelEntities, key: ViewKey, seq: number): Publication | undefined {
  const pinned = replica.opened.has(key) || activeRun(model, key);
  if (replica.releasing.has(key)) {
    const held = replica.bodies.get(key);
    if (held !== undefined) return publication({ ...held, pinned });
  }
  if (key.startsWith("queue-day:")) return queueBody(replica, model, key, pinned);
  const render = () => renderPublication(key, () => renderModelView(replica, model, { key, pinned, bodySeq: seq }));
  const id = runKey(key);
  const history = id === undefined ? key.startsWith("startup:") && replica.database !== replica.history : model.archived.has(id);
  if (key === "lifecycle") return replica.database.withAuthorityReadSnapshot(() =>
    sourcePosition(replica.database).seq === replica.cursor?.seq ? render() : undefined);
  if (notificationKey(key)) return historyResult(replica.database.withAuthorityReadSnapshot(() => currentHistoryView(replica, render)));
  return historyResult(history ? currentHistoryView(replica, render) : render());
}

function historyResult(result: Publication | typeof HISTORY_MOVED): Publication | undefined {
  return result === HISTORY_MOVED ? undefined : result;
}
