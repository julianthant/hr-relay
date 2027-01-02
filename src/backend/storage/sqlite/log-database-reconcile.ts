import { TimelineEventRecordSchema, timelineAppendContent, type TimelineAppend, type TimelineEventRecord } from "../../../models/events/timeline.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deriveStableUuid } from "../../../rules/identity/stable-uuid.js";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { z } from "zod";
import { RUN_EVIDENCE_SQL, timelineEventFromRow } from "./timeline-repository.js";
import { LogAppendRefusalSchema, type LogAppendResult, type LogMutation } from "../events/log-mutations.js";
import { fileStatus } from "../file-identity.js";
import { existingDatabaseLocation, readIntPragma } from "./authority-connection.js";
import type { Sidecar } from "./profile-local-databases.js";

export const LogPositionSchema = z.strictObject({ cursor: z.number().int().nonnegative() });
export const LogStateSchema = z.strictObject({ cursor: z.number().int().nonnegative(), history: z.string() });
const HistoryThroughSchema = z.strictObject({ history_through: z.number().int().nonnegative() });
const OwnerIdSchema = z.string();
export const rowKeySchema = z.strictObject({ cursor: z.number().int().positive(), id: z.uuid(), payload_json: z.string() });

export function inTransaction<T>(db: DatabaseSync, begin: "BEGIN" | "BEGIN IMMEDIATE", work: () => T, protect?: (commit: () => void) => void): T {
  db.exec(begin);
  let committed = false;
  const commit = () => {
    db.exec("COMMIT");
    committed = true;
  };
  try {
    const result = work();
    if (protect) protect(commit);
    else commit();
    return result;
  } catch (error) {
    if (committed) throw error;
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

function evidenceMoves(cursors: number[], range: StatementSync) {
  const moves = new Map<number, TimelineEventRecord["cursor"]>();
  const before = new Map<number, number[]>();
  let next = Infinity, first = Infinity, last = 0, index = 0;
  for (const cursor of cursors.reverse()) {
    next = Math.min(next, cursor);
    if (cursor === next) continue;
    const earlier = before.get(next) ?? [];
    earlier.push(cursor);
    before.set(next, earlier);
    first = next;
    last = Math.max(last, cursor);
  }
  if (before.size === 0) return moves;
  const slots = range.all(first, last).map(row => TimelineEventRecordSchema.shape.cursor.parse(row.cursor));
  const pending = new Set<number>(slots);
  for (const cursor of pending) {
    for (const source of [...(before.get(cursor)?.reverse() ?? []), cursor]) {
      const target = slots[index++];
      if (target === undefined || !pending.delete(source)) throw new Error("timeline-replay-cursor-missing");
      if (source !== target) moves.set(source, target);
    }
  }
  return moves;
}
function restoreEvidenceOrder(log: Sidecar, moves: ReturnType<typeof evidenceMoves>, take: StatementSync) {
  for (const start of moves.keys()) {
    let record: TimelineEventRecord | undefined = timelineEventFromRow(take.get(start));
    while (record !== undefined) {
      const cursor = moves.get(record.cursor);
      if (cursor === undefined) throw new Error("timeline-replay-cursor-missing");
      moves.delete(record.cursor);
      const moved: TimelineEventRecord = { ...record, cursor };
      record = cursor === start ? undefined : timelineEventFromRow(take.get(cursor));
      log.append(moved, canonicalJsonStringify(moved));
    }
  }
}

export const replayRunEvidence = (state: DatabaseSync, timelineLog: Sidecar, order?: { range: StatementSync; take: StatementSync }) => inTransaction(state, "BEGIN", () =>
  inTransaction(timelineLog.db, "BEGIN IMMEDIATE", () => {
    const records = loggedRunEvidence(state, timelineLog);
    if (!order) for (const record of records) appendNext(timelineLog, record);
    else restoreEvidenceOrder(timelineLog, evidenceMoves(Array.from(records, record => appendNext(timelineLog, record).record.cursor), order.range), order.take);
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
  const runIdSchema = z.strictObject({ run_id: z.string() });
  const tombstones = state.prepare(`SELECT ids.value AS run_id FROM json_each(?) ids
    JOIN main.deleted_runs deleted ON deleted.run_id=ids.value ORDER BY ids.key`);
  for (const sidecar of opened) {
    const expired = sidecar.table === "timeline_events" ? " UNION SELECT run_id FROM expired_run_evidence WHERE run_id IS NOT NULL" : "";
    const represented = sidecar.db.prepare(`SELECT DISTINCT run_id FROM ${sidecar.table} WHERE run_id IS NOT NULL${expired}`).all()
      .map(row => runIdSchema.parse(row).run_id);
    if (represented.length === 0) continue;
    const runIds = tombstones.all(JSON.stringify(represented)).map(row => runIdSchema.parse(row).run_id);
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

export function appendOutcome(append: () => LogAppendResult): LogAppendResult {
  try { return append(); }
  catch (error) {
    const refusal = LogAppendRefusalSchema.safeParse(error instanceof Error ? error.message : undefined);
    if (refusal.success) return refusal.data;
    throw error;
  }
}

class PruneDeferred extends Error {}

type PruneAuthority = Readonly<{
  path: string;
  identity: Readonly<{ dev: number | bigint; ino: number | bigint }>;
  validateFile: (path: string, required: boolean) => boolean;
  verify: (state: DatabaseSync) => void;
  writeBatch: (db: DatabaseSync, write: () => void, protect?: (commit: () => void) => void) => void;
}>;

function assertPrunePath({ path, identity, validateFile }: PruneAuthority) {
  validateFile(path, true);
  for (const suffix of ["-wal", "-shm", "-journal"]) validateFile(path + suffix, false);
  const current = fileStatus(path);
  if (current.dev !== identity.dev || current.ino !== identity.ino) throw new Error("log-prune-authority-mismatch");
}

const terminalOwners = (state: DatabaseSync) => state.prepare(`SELECT runs.id FROM json_each(?) ids CROSS JOIN main.runs
  WHERE runs.id=ids.value AND runs.state='terminal' AND json_extract(runs.lifecycle_json,'$.lifecycle.state')='terminal'`);

function confirmOwners(terminal: ReturnType<typeof terminalOwners>, owners: readonly string[]) {
  const confirmed = terminal.all(JSON.stringify(owners));
  if (confirmed.length !== owners.length) throw new PruneDeferred("log-prune-owner-changed");
}

function commitPrune(authority: PruneAuthority, owners: Set<string>, commit: () => void, pruneOnly: boolean) {
  if (!owners.size) return commit();
  assertPrunePath(authority);
  using state = new DatabaseSync(existingDatabaseLocation(authority.path), {
    timeout: 0, enableDoubleQuotedStringLiterals: false, allowExtension: false, defensive: true,
  });
  let acquired = false;
  try {
    authority.writeBatch(state, () => {
      acquired = true;
      assertPrunePath(authority);
      authority.verify(state);
      confirmOwners(terminalOwners(state), [...owners]);
      commit();
    });
  } catch (error) {
    if (!acquired && pruneOnly && error instanceof Error && "errcode" in error && error.errcode === 5) {
      throw new PruneDeferred("log-prune-authority-busy", { cause: error });
    }
    throw error;
  }
}

export function writeLogBatch(mutations: readonly LogMutation[], db: DatabaseSync, authority: PruneAuthority, write: (owners: Set<string>) => void) {
  const owners = new Set<string>();
  const pruneOnly = mutations.every(mutation => mutation.kind === "prune");
  try { authority.writeBatch(db, () => write(owners), commit => commitPrune(authority, owners, commit, pruneOnly)); }
  catch (error) {
    if (!(error instanceof PruneDeferred) || !pruneOnly) throw error;
    return "deferred";
  }
  return "committed";
}

function pruneTerminalRuns(state: DatabaseSync, db: DatabaseSync, remove: () => void) {
  const owners = new Map<string, boolean>();
  const lookup = () => ({ version: readIntPragma(state, "data_version"), terminal: terminalOwners(state) });
  let check: ReturnType<typeof lookup> | undefined;
  db.function("terminal_owner", { directOnly: true }, value => {
    if (value === null) return 1;
    const id = OwnerIdSchema.parse(value);
    if (!owners.has(id)) {
      check ??= lookup();
      owners.set(id, check.terminal.get(JSON.stringify([id])) !== undefined);
    }
    return owners.get(id) ? 1 : 0;
  });
  try {
    remove();
    const deleted = [...owners].filter(([, terminal]) => terminal).map(([id]) => id);
    if (check && check.version !== readIntPragma(state, "data_version")) confirmOwners(check.terminal, deleted);
    return deleted;
  } finally {
    owners.clear();
    check = undefined;
  }
}

export const pruneTimeline = (state: DatabaseSync, timelineLog: Sidecar, before: string) => {
  return pruneTerminalRuns(state, timelineLog.db, () => {
    const { history_through: through } = HistoryThroughSchema.parse(timelineLog.db.prepare("SELECT history_through FROM log_position WHERE id=1").get());
    timelineLog.db.exec(`CREATE TEMP TRIGGER remember_expired_run_evidence AFTER DELETE ON main.timeline_events
      WHEN (SELECT ${RUN_EVIDENCE_SQL} FROM (SELECT OLD.kind AS kind, OLD.payload_json AS payload_json))
      BEGIN INSERT INTO expired_run_evidence VALUES(OLD.id,OLD.run_id); END`);
    try {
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
      DELETE FROM timeline_events WHERE CASE WHEN retention_class = 'ordinary' AND retention_date < ?1 AND cursor > ?2
        AND kind <> 'gate.resolved'
        AND cursor NOT IN (SELECT cursor FROM span_peers WHERE NOT peer_expires)
        THEN terminal_owner(run_id) ELSE 0 END`).run(before, through);
    } finally { timelineLog.db.exec("DROP TRIGGER temp.remember_expired_run_evidence"); }
  });
};
export const pruneDebug = (state: DatabaseSync, dashboardLog: Sidecar, before: string) => {
  return pruneTerminalRuns(state, dashboardLog.db, () => {
    dashboardLog.db.prepare(`WITH sse_expiry AS MATERIALIZED (
        SELECT cursor, min(pinned = 0) OVER stream AND max(retention_date) OVER stream < ?1 AS expires
        FROM debug_events WHERE json_extract(payload_json,'$.payload.event.category') = 'sse'
          AND json_extract(payload_json,'$.payload.event.phase') IN ('started', 'settled')
        WINDOW stream AS (PARTITION BY json_extract(payload_json,'$.scope'),
          json_extract(payload_json,'$.payload.event.correlationId'))
      )
      DELETE FROM debug_events WHERE pinned = 0 AND retention_date < ?1
        AND CASE WHEN COALESCE((SELECT expires FROM sse_expiry WHERE cursor = debug_events.cursor), 1)
        THEN terminal_owner(run_id) ELSE 0 END`).run(before);
  });
};
