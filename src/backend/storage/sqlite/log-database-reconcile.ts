import { TimelineEventRecordSchema, timelineAppendContent, type TimelineAppend, type TimelineEventRecord } from "../../../models/events/timeline.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deriveStableUuid } from "../../../rules/identity/stable-uuid.js";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { RUN_EVIDENCE_SQL, timelineEventFromRow } from "./timeline-repository.js";
import type { Sidecar } from "./profile-local-databases.js";
import type { LogMutation } from "../events/log-mutations.js";
import { existingDatabaseLocation } from "./authority-connection.js";
import { fileStatus } from "../file-identity.js";

export const LogPositionSchema = z.strictObject({ cursor: z.number().int().nonnegative() });
export const LogStateSchema = z.strictObject({ cursor: z.number().int().nonnegative(), history: z.string() });
const HistoryThroughSchema = z.strictObject({ history_through: z.number().int().nonnegative() });
const RunMembershipSchema = z.strictObject({ run_id: z.string() });
export const rowKeySchema = z.strictObject({ cursor: z.number().int().positive(), id: z.uuid(), payload_json: z.string() });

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

export function* loggedRunEvidence(state: DatabaseSync, timelineLog: Sidecar): Generator<TimelineAppend> {
  const expired = timelineLog.db.prepare("SELECT 1 FROM expired_run_evidence WHERE id=?");
  for (const raw of state.prepare(`SELECT evidence.* FROM main.run_evidence evidence
    WHERE evidence.kind <> 'operation-confirmed'
    AND NOT EXISTS(SELECT 1 FROM main.deleted_runs WHERE run_id=evidence.run_id)
    ORDER BY evidence.cursor`).iterate()) {
    const { cursor: _cursor, ...record } = timelineEventFromRow(raw);
    if (expired.get(record.eventId) === undefined) yield record;
  }
}

export const replayRunEvidence = (state: DatabaseSync, timelineLog: Sidecar) => inTransaction(state, "BEGIN", () =>
  inTransaction(timelineLog.db, "BEGIN IMMEDIATE", () => {
    for (const record of loggedRunEvidence(state, timelineLog)) appendNext(timelineLog, record);
  }));

export const reconcileHistory = (state: DatabaseSync, timelineLog: Sidecar, archive: boolean, archiveIdentity: string) => inTransaction(state, "BEGIN", () => inTransaction(timelineLog.db, "BEGIN IMMEDIATE", () => {
  const previous = LogStateSchema.parse(timelineLog.position.get());
  const history = archive ? `checkpoint-owner-v1:${archiveIdentity}` : archiveIdentity;
  if (previous.history === history) return;
  const { history_through: through } = HistoryThroughSchema.parse(timelineLog.db.prepare("SELECT history_through FROM log_position WHERE id=1").get());
  const native = timelineLog.db.prepare("SELECT * FROM timeline_events WHERE cursor>? ORDER BY cursor").all(through).map(timelineEventFromRow);
  timelineLog.clear.run();
  let archived = 0;
  if (archive) {
    for (const raw of state.prepare("SELECT * FROM history.timeline_events WHERE kind NOT IN ('operation-confirmed','debug') ORDER BY cursor").iterate()) {
      const record = timelineEventFromRow(raw);
      const mirrored = record.payload.kind === "checkpoint-recorded" ? {
        ...record, eventId: deriveStableUuid("isolated-history-log-checkpoint", canonicalJsonStringify([record.payload.runId, record.eventId])),
      } : record;
      timelineLog.append(mirrored, canonicalJsonStringify(mirrored));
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
    .run(history, archived, shift, last);
}));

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

const refreshTerminalMembership = (state: DatabaseSync, sidecar: Sidecar, before: string, through?: number) => {
  const { db } = sidecar;
  db.exec("DELETE FROM temp.live_runs");
  const insert = db.prepare("INSERT INTO temp.live_runs(id) VALUES(?)");
  const terminal = state.prepare(`SELECT id FROM main.runs
    WHERE id=? AND state='terminal' AND json_extract(lifecycle_json,'$.lifecycle.state') IS 'terminal'`);
  const candidates = sidecar.expiredRuns(db);
  const ids = new Set<string>();
  for (const raw of through === undefined ? candidates.iterate(before) : candidates.iterate(before, through)) {
    ids.add(RunMembershipSchema.parse(raw).run_id);
  }
  for (const id of ids) if (terminal.get(id) !== undefined) insert.run(id);
};
function prepareTimelinePrune(timelineLog: Sidecar) {
  const remove = timelineLog.db.prepare(`WITH span_peers AS MATERIALIZED (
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
      AND (run_id IS NULL OR run_id IN (SELECT id FROM temp.live_runs))
      AND cursor NOT IN (SELECT cursor FROM span_peers WHERE NOT peer_expires)`);
  return (state: DatabaseSync, before: string) => {
    const { history_through: through } = HistoryThroughSchema.parse(timelineLog.db.prepare("SELECT history_through FROM log_position WHERE id=1").get());
    refreshTerminalMembership(state, timelineLog, before, through);
    timelineLog.db.exec(`CREATE TEMP TRIGGER remember_expired_run_evidence AFTER DELETE ON main.timeline_events
      WHEN (SELECT ${RUN_EVIDENCE_SQL} FROM (SELECT OLD.kind AS kind, OLD.payload_json AS payload_json))
      BEGIN INSERT INTO expired_run_evidence VALUES(OLD.id,OLD.run_id); END`);
    try { remove.run(before, through); }
    finally { timelineLog.db.exec("DROP TRIGGER temp.remember_expired_run_evidence"); }
  };
}

function prepareDebugPrune(dashboardLog: Sidecar) {
  const remove = dashboardLog.db.prepare(`WITH sse_expiry AS MATERIALIZED (
      SELECT cursor, min(pinned = 0) OVER stream AND max(retention_date) OVER stream < ?1 AS expires
      FROM debug_events WHERE json_extract(payload_json,'$.payload.event.category') = 'sse'
        AND json_extract(payload_json,'$.payload.event.phase') IN ('started', 'settled')
      WINDOW stream AS (PARTITION BY json_extract(payload_json,'$.scope'),
        json_extract(payload_json,'$.payload.event.correlationId'))
    )
    DELETE FROM debug_events WHERE pinned = 0 AND retention_date < ?1
      AND COALESCE((SELECT expires FROM sse_expiry WHERE cursor = debug_events.cursor), 1)
      AND (run_id IS NULL OR run_id IN (SELECT id FROM temp.live_runs))`);
  return (state: DatabaseSync, before: string) => {
    refreshTerminalMembership(state, dashboardLog, before);
    remove.run(before);
  };
}

function prepareLogPrune(sidecar: Sidecar, mutations: readonly LogMutation[]) {
  const timeline = sidecar.table === "timeline_events";
  if (!mutations.some(mutation => mutation.kind === "prune" &&
    (timeline ? mutation.timelineBefore : mutation.debugBefore) !== undefined)) return undefined;
  sidecar.db.exec("CREATE TEMP TABLE IF NOT EXISTS live_runs(id TEXT PRIMARY KEY) STRICT");
  return timeline ? prepareTimelinePrune(sidecar) : prepareDebugPrune(sidecar);
}

type PruneAuthority = Readonly<{
  path: string;
  identity: Readonly<{ dev: number | bigint; ino: number | bigint }>;
  validateFile: (path: string, required: boolean) => boolean;
  verify: (state: DatabaseSync) => void;
}>;

function assertPrunePath({ path, identity, validateFile }: PruneAuthority): void {
  validateFile(path, true);
  for (const suffix of ["-wal", "-shm", "-journal"]) validateFile(path + suffix, false);
  const current = fileStatus(path);
  if (current.dev !== identity.dev || current.ino !== identity.ino) throw new Error("log-prune-authority-mismatch");
}

function writeBatch(db: DatabaseSync, write: () => void): void {
  inTransaction(db, "BEGIN IMMEDIATE", write);
}

function withPruneAuthority(authority: PruneAuthority, work: (state: DatabaseSync) => void): void {
  assertPrunePath(authority);
  using state = new DatabaseSync(existingDatabaseLocation(authority.path), {
    timeout: 5000, enableDoubleQuotedStringLiterals: false, allowExtension: false, defensive: true,
  });
  writeBatch(state, () => {
    assertPrunePath(authority);
    authority.verify(state);
    work(state);
  });
}

export function applyPrunableLogBatch(
  sidecar: Sidecar,
  mutations: readonly LogMutation[],
  authority: PruneAuthority,
  write: (prune: (before: string) => void) => void,
): void {
  const prune = prepareLogPrune(sidecar, mutations);
  if (prune === undefined) {
    writeBatch(sidecar.db, () => write(() => { throw new Error("log-prune-not-prepared"); }));
    return;
  }
  withPruneAuthority(authority, state => writeBatch(sidecar.db, () => {
    write(before => prune(state, before));
  }));
}
