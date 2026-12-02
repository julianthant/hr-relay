import { TimelineEventRecordSchema, timelineAppendContent, type TimelineAppend, type TimelineEventRecord } from "../../../models/events/timeline.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { RUN_EVIDENCE_SQL, timelineEventFromRow } from "./timeline-repository.js";
import type { Sidecar } from "./profile-local-databases.js";

export const LogPositionSchema = z.strictObject({ cursor: z.number().int().nonnegative() });
export const LogStateSchema = z.strictObject({ cursor: z.number().int().nonnegative(), history: z.string() });
const HistoryThroughSchema = z.strictObject({ history_through: z.number().int().nonnegative() });
const LiveRunSchema = z.strictObject({ id: z.string() });
export const rowKeySchema = z.strictObject({ cursor: z.number().int().positive(), id: z.uuid(), payload_json: z.string() });

/** The archived history a log reconcile mirrors: whether one is attached, its file identity and the cursors it occupies. */
export type ArchiveLineage = Readonly<{ archive: boolean; archiveIdentity: string; offset: number }>;

export function inTransaction<T>(db: DatabaseSync, begin: "BEGIN" | "BEGIN IMMEDIATE", work: () => T): T {
  db.exec(begin);
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); }
    catch (rollback) { throw new AggregateError([error, rollback], "log-database-rollback-failed", { cause: rollback }); }
    throw error;
  }
}

/** An exact retry keeps the stored cursor and content. */
export function appendNext(sidecar: Sidecar, record: TimelineAppend): Readonly<{ state: "inserted" | "existing"; record: TimelineEventRecord }> {
  const existing = sidecar.byId.get(record.eventId);
  if (existing !== undefined) {
    const stored = sidecar.read(existing);
    if (timelineAppendContent(stored) !== canonicalJsonStringify(record)) throw new Error("timeline-event-identity-conflict");
    return { state: "existing", record: stored };
  }
  const { cursor } = LogStateSchema.parse(sidecar.position.get());
  const stored = TimelineEventRecordSchema.parse({ ...record, cursor: cursor + 1 });
  sidecar.append(stored, canonicalJsonStringify(stored));
  sidecar.advance.run(stored.cursor);
  return { state: "inserted", record: stored };
}

/** State survives a lost producer queue. Replay the same IDs without reviving rows removed by retention. */
export const replayRunEvidence = (state: DatabaseSync, timelineLog: Sidecar) => inTransaction(state, "BEGIN", () =>
  inTransaction(timelineLog.db, "BEGIN IMMEDIATE", () => {
    const expired = timelineLog.db.prepare("SELECT 1 FROM expired_run_evidence WHERE id=?");
    for (const raw of state.prepare(`SELECT evidence.* FROM main.run_evidence evidence
      WHERE evidence.kind <> 'operation-confirmed'
      AND NOT EXISTS(SELECT 1 FROM main.deleted_runs WHERE run_id=evidence.run_id)
      ORDER BY evidence.cursor`).iterate()) {
      const { cursor: _cursor, ...record } = timelineEventFromRow(raw);
      if (expired.get(record.eventId) === undefined) appendNext(timelineLog, record);
    }
  }));

/** A predecessor store still holds its log rows: the files mirror them, archived history first. */
export const reconcilePredecessor = (state: DatabaseSync, opened: readonly Sidecar[], lineage: ArchiveLineage, restoring: boolean) => inTransaction(state, "BEGIN", () => {
  const { archive, archiveIdentity, offset } = lineage;
  for (const entry of opened) {
    const isTimeline = entry.table === "timeline_events";
    const source = isTimeline && archive ? "temp.timeline_events" : `main.${entry.table}`;
    const predicate = isTimeline ? "kind<>'operation-confirmed'" : "1";
    const sourceRow = state.prepare(`SELECT * FROM ${source} WHERE cursor=? AND ${predicate}`);
    const history = isTimeline ? archiveIdentity : "";
    inTransaction(entry.db, "BEGIN IMMEDIATE", () => {
      const previous = LogStateSchema.parse(entry.position.get());
      if (previous.history !== history || restoring) {
        entry.clear.run();
        entry.reset.run(history);
      }
      const stale: number[] = [];
      for (const raw of entry.keys.iterate()) {
        const { cursor, id, payload_json: payload } = rowKeySchema.parse(raw);
        const row = sourceRow.get(cursor);
        if (row === undefined) stale.push(cursor);
        else if (row.id !== id || row.payload_json !== payload) throw new Error("log-database-source-mismatch");
      }
      for (const cursor of stale) entry.remove.run(cursor);
      for (const row of state.prepare(`SELECT * FROM ${source} WHERE ${predicate} ORDER BY cursor`).iterate()) {
        entry.append(entry.read(row), row.payload_json);
      }
      const sequence = LogPositionSchema.parse(state.prepare("SELECT coalesce((SELECT seq FROM main.sqlite_sequence WHERE name=?),0) AS cursor")
        .get(entry.table)).cursor;
      entry.advance.run(sequence + (isTimeline ? offset : 0));
      if (isTimeline) entry.db.prepare("UPDATE log_position SET history_through=? WHERE id=1").run(offset);
    });
  }
});

/** Archived history occupies the lowest timeline cursors; a changed archive replaces them and moves native rows above it. */
export const reconcileHistory = (state: DatabaseSync, timelineLog: Sidecar, lineage: ArchiveLineage, restoring: boolean) => inTransaction(state, "BEGIN", () => inTransaction(timelineLog.db, "BEGIN IMMEDIATE", () => {
  const { archive, archiveIdentity } = lineage;
  const previous = LogStateSchema.parse(timelineLog.position.get());
  if (previous.history === archiveIdentity && !restoring) return;
  const { history_through: through } = HistoryThroughSchema.parse(timelineLog.db.prepare("SELECT history_through FROM log_position WHERE id=1").get());
  const native = restoring ? [] : timelineLog.db.prepare("SELECT * FROM timeline_events WHERE cursor>? ORDER BY cursor").all(through).map(timelineEventFromRow);
  timelineLog.clear.run();
  let archived = 0;
  if (archive) {
    for (const raw of state.prepare("SELECT * FROM history.timeline_events WHERE kind NOT IN ('operation-confirmed','debug') ORDER BY cursor").iterate()) {
      const record = timelineEventFromRow(raw);
      timelineLog.append(record, canonicalJsonStringify(record));
      archived = record.cursor;
    }
  }
  const first = native[0]?.cursor;
  const shift = first !== undefined && first <= archived ? archived - first + 1 : 0;
  let last = archived;
  for (const record of native) {
    const moved = TimelineEventRecordSchema.parse({ ...record, cursor: record.cursor + shift });
    timelineLog.append(moved, canonicalJsonStringify(moved));
    last = moved.cursor;
  }
  timelineLog.db.prepare("UPDATE log_position SET history=?,history_through=?,cursor=max(cursor+?,?) WHERE id=1")
    .run(archiveIdentity, archived, shift, last);
}));

/** A run deleted before the writer handled its purge leaves a tombstone in state: its log rows go at the next reconcile. */
export const purgeDeletedRuns = (state: DatabaseSync, opened: readonly Sidecar[]) => inTransaction(state, "BEGIN", () => {
  const tombstone = state.prepare("SELECT 1 FROM main.deleted_runs WHERE run_id=?");
  for (const sidecar of opened) {
    const expired = sidecar.table === "timeline_events" ? " UNION SELECT run_id FROM expired_run_evidence WHERE run_id IS NOT NULL" : "";
    const runIds = sidecar.db.prepare(`SELECT DISTINCT run_id FROM ${sidecar.table} WHERE run_id IS NOT NULL${expired}`).all()
      .map(row => z.object({ run_id: z.string() }).parse(row).run_id).filter(runId => tombstone.get(runId) !== undefined);
    if (runIds.length > 0) inTransaction(sidecar.db, "BEGIN IMMEDIATE", () => purgeLogRuns(sidecar, runIds));
  }
});

export function purgeLogRuns(sidecar: Sidecar, runIds: readonly string[]): void {
  const expired = sidecar.table === "timeline_events" ? sidecar.db.prepare("DELETE FROM expired_run_evidence WHERE run_id=?") : undefined;
  for (const runId of runIds) {
    sidecar.removeRun.run(runId);
    expired?.run(runId);
  }
}

const refreshLiveRuns = (state: DatabaseSync, db: DatabaseSync) => {
  db.exec("CREATE TEMP TABLE IF NOT EXISTS live_runs(id TEXT PRIMARY KEY) STRICT; DELETE FROM temp.live_runs");
  const insert = db.prepare("INSERT INTO temp.live_runs(id) VALUES(?)");
  for (const raw of state.prepare("SELECT id FROM main.runs WHERE state<>'terminal'").iterate()) insert.run(LiveRunSchema.parse(raw).id);
};
export const pruneTimeline = (state: DatabaseSync, timelineLog: Sidecar, before: string) => {
  refreshLiveRuns(state, timelineLog.db);
  const { history_through: through } = HistoryThroughSchema.parse(timelineLog.db.prepare("SELECT history_through FROM log_position WHERE id=1").get());
  timelineLog.db.exec(`CREATE TEMP TRIGGER remember_expired_run_evidence AFTER DELETE ON main.timeline_events
    WHEN (SELECT ${RUN_EVIDENCE_SQL} FROM (SELECT OLD.kind AS kind, OLD.payload_json AS payload_json))
    BEGIN INSERT INTO expired_run_evidence VALUES(OLD.id,OLD.run_id); END`);
  try {
    // Pair adjacent span boundaries at their native identity before deleting either side.
    timelineLog.db.prepare(`WITH span_peers AS MATERIALIZED (
      SELECT cursor, CASE WHEN kind = 'span.ended'
        THEN lag(kind = 'span.ended' OR expires, 1, 1) OVER span
        ELSE lead(kind = 'span.ended' AND expires, 1, 0) OVER span
        END AS peer_expires
      FROM (
        SELECT cursor, kind, run_id, worker_id, workflow, payload_json,
          retention_class = 'ordinary' AND retention_date < ?1 AS expires
        FROM timeline_events WHERE kind IN ('span.started', 'span.ended', 'run.claimed')
      )
      WINDOW span AS (PARTITION BY run_id, worker_id, workflow,
        CASE WHEN kind = 'run.claimed' THEN 'run' ELSE json_extract(payload_json,'$.payload.event.kind') END,
        json_extract(payload_json,'$.payload.event.pid'),
        json_extract(payload_json,'$.payload.event.attempt'),
        json_extract(payload_json,'$.payload.event.traceId'),
        json_extract(payload_json,'$.payload.event.spanPath'),
        json_extract(payload_json,'$.payload.event.workerId'),
        json_extract(payload_json,'$.payload.event.claimGeneration')
        ORDER BY cursor)
    )
    DELETE FROM timeline_events WHERE retention_class = 'ordinary' AND retention_date < ?1 AND cursor > ?2
      AND kind <> 'gate.resolved'
      AND (run_id IS NULL OR run_id NOT IN (SELECT id FROM temp.live_runs))
      AND cursor NOT IN (SELECT cursor FROM span_peers WHERE NOT peer_expires)`).run(before, through);
  } finally { timelineLog.db.exec("DROP TRIGGER temp.remember_expired_run_evidence"); }
};
export const pruneDebug = (state: DatabaseSync, dashboardLog: Sidecar, before: string) => {
  refreshLiveRuns(state, dashboardLog.db);
  // An SSE start and its settle expire together, when the later of the two does.
  dashboardLog.db.prepare(`WITH sse_expiry AS MATERIALIZED (
      SELECT cursor, min(pinned = 0) OVER stream AND max(retention_date) OVER stream < ?1 AS expires
      FROM debug_events WHERE json_extract(payload_json,'$.payload.event.category') = 'sse'
        AND json_extract(payload_json,'$.payload.event.phase') IN ('started', 'settled')
      WINDOW stream AS (PARTITION BY json_extract(payload_json,'$.scope'),
        json_extract(payload_json,'$.payload.event.correlationId'))
    )
    DELETE FROM debug_events WHERE pinned = 0 AND retention_date < ?1
      AND COALESCE((SELECT expires FROM sse_expiry WHERE cursor = debug_events.cursor), 1)
      AND (run_id IS NULL OR run_id NOT IN (SELECT id FROM temp.live_runs))`).run(before);
};
