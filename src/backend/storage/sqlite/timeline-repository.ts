import type { DatabaseSync, StatementSync } from "node:sqlite";
import { SpanEventWireSchema } from "../../../models/events/types.js";
import { z } from "zod";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { RunIdSchema } from "../../../rules/identity/ids.js";
import { changeLogTriggers } from "./authority-change-log.js";
import { TimelineAppendSchema, TimelineEventRecordSchema, TimelinePageRequestSchema,
  timelineAppendContent, type TimelineAppend, type TimelineEventRecord, type TimelineRepository } from "../../../models/events/timeline.js";

const RowSchema = z.strictObject({
  cursor: z.number().int().positive(), id: z.string(), workflow: z.string().nullable(),
  run_id: z.string().nullable(), worker_id: z.string().nullable(), retention_date: z.string(),
  retention_class: z.enum(["ordinary", "confirmed-operation", "protected"]), payload_json: z.string(),
  kind: z.string(), occurred_at: z.string(), recorded_at: z.string(), operation_id: z.string().nullable(),
  operation_generation: z.number().int().positive().nullable(), confirmed_at: z.string().nullable(), system: z.string().nullable(),
});
const DebugRowSchema = z.strictObject({
  cursor: z.number().int().positive(), id: z.string(), workflow: z.string().nullable(), run_id: z.string().nullable(),
  worker_id: z.string().nullable(), occurred_at: z.string(), recorded_at: z.string(), retention_date: z.string(),
  pinned: z.union([z.literal(0), z.literal(1)]), payload_json: z.string(),
});
const EventIdSchema = z.uuid();
const HighWaterMarkSchema = z.strictObject({ cursor: z.number().int().nonnegative() });

/** Safe diagnostics contain schema-owned field names, never observed keys or values. */
export class TimelineRecordError extends Error {}

const SPAN_FIELDS = new Set(SpanEventWireSchema.options.flatMap((schema) => Object.keys(schema.shape)));

function invalidTimelineRecord(value: unknown): TimelineRecordError {
  const span = z.object({ payload: z.object({ kind: z.literal("span"), event: z.unknown() }) }).safeParse(value);
  if (span.success) {
    const parsed = SpanEventWireSchema.safeParse(span.data.payload.event);
    if (!parsed.success) {
      const fields = [...new Set(parsed.error.issues.map((issue) => {
        const field = issue.path[0];
        return typeof field === "string" && SPAN_FIELDS.has(field) ? field : "$";
      }))].slice(0, 8);
      return new TimelineRecordError(`timeline-record-invalid: strict span schema at ${fields.join(", ")}`);
    }
  }
  return new TimelineRecordError("timeline-record-invalid");
}

function recordFromJson(json: string): TimelineEventRecord {
  let value: unknown;
  try { value = JSON.parse(json); } catch { throw new TimelineRecordError("timeline-record-invalid"); }
  const parsedRecord = TimelineEventRecordSchema.safeParse(value);
  if (!parsedRecord.success) throw invalidTimelineRecord(value);
  return parsedRecord.data;
}

// Validate mirrored columns on reads; external writes can bypass SQLite checks.
export const timelineEventFromRow = (raw: unknown): TimelineEventRecord => storedTimelineEvent(raw, false);
/** A predecessor store (before migration 39) still holds its debug rows in the timeline, pinned ones as protected. */
export const predecessorTimelineEventFromRow = (raw: unknown): TimelineEventRecord => storedTimelineEvent(raw, true);

function storedTimelineEvent(raw: unknown, predecessorDebug: boolean): TimelineEventRecord {
  const parsedRow = RowSchema.safeParse(raw);
  if (!parsedRow.success) throw new TimelineRecordError("timeline-record-invalid");
  const row = parsedRow.data;
  const record = recordFromJson(row.payload_json);
  if (record.payload.kind === "debug" && !predecessorDebug) throw new TimelineRecordError("timeline-record-invalid");
  const retentionClass = record.payload.kind === "debug" ? (record.payload.event.pinned ? "protected" : "ordinary") : timelineRetentionClass(record);
  if (row.cursor !== record.cursor || row.id !== record.eventId || row.workflow !== (record.workflow ?? null)
    || row.run_id !== (record.scope.kind === "run" ? record.scope.runId : null)
    || row.worker_id !== (record.scope.kind === "worker" ? record.scope.workerId : null)
    || row.retention_date !== record.retentionDate || row.recorded_at !== record.recordedAt || row.occurred_at !== record.occurredAt
    || row.kind !== (record.payload.kind === "span" ? record.payload.event.t : record.payload.kind)
    || row.retention_class !== retentionClass
    || row.operation_id !== (record.payload.kind === "operation-confirmed" ? record.payload.facts.writeIntentId : null)
    || row.operation_generation !== (record.payload.kind === "operation-confirmed" ? record.payload.facts.intentGeneration : null)
    || row.confirmed_at !== (record.payload.kind === "operation-confirmed" ? record.payload.facts.confirmedAt : null)
    || row.system !== (record.payload.kind === "operation-confirmed" ? record.payload.facts.system : null)
    || (row.retention_class === "confirmed-operation") !== (record.payload.kind === "operation-confirmed")) {
    throw new Error("timeline-event-column-mismatch");
  }
  return record;
}

export function debugEventFromRow(raw: unknown): TimelineEventRecord {
  const parsedRow = DebugRowSchema.safeParse(raw);
  if (!parsedRow.success) throw new TimelineRecordError("timeline-record-invalid");
  const row = parsedRow.data;
  const record = recordFromJson(row.payload_json);
  if (record.payload.kind !== "debug" || row.cursor !== record.cursor || row.id !== record.eventId
    || row.workflow !== (record.workflow ?? null) || row.run_id !== (record.scope.kind === "run" ? record.scope.runId : null)
    || row.worker_id !== (record.scope.kind === "worker" ? record.scope.workerId : null)
    || row.retention_date !== record.retentionDate || row.recorded_at !== record.recordedAt || row.occurred_at !== record.occurredAt
    || (row.pinned === 1) !== record.payload.event.pinned) {
    throw new Error("debug-event-column-mismatch");
  }
  return record;
}

/** Kinds that decide run or step state stay in `state.db` as run evidence; every other kind is a log row only. */
const RUN_EVIDENCE_PAYLOAD_KINDS = [
  "operation-confirmed", "recovery-activity-started", "recovery-activity-ended", "checkpoint-recorded", "checkpoint-replayed",
  "write-parked", "workbook-write-recorded", "workbook-reference-row-selected", "failure-resolution",
] as const;
const RUN_EVIDENCE_SPAN_KINDS = ["run.queued", "gate.opened", "gate.resolved", "transaction.fenced", "data.observed"] as const;
const RUN_EVIDENCE_KINDS = [...RUN_EVIDENCE_PAYLOAD_KINDS, ...RUN_EVIDENCE_SPAN_KINDS] as const;
const RunEvidenceKindSchema = z.enum(RUN_EVIDENCE_KINDS);
/** Run evidence's table: `run_evidence` from the log cutover on, the old `timeline_events` in a stopped predecessor store. */
export function runEvidenceTable(database: DatabaseSync): "run_evidence" | "timeline_events" {
  return database.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='run_evidence'").get() === undefined
    ? "timeline_events" : "run_evidence";
}

export const RUN_EVIDENCE_SQL = `(kind IN (${RUN_EVIDENCE_KINDS.map(kind => `'${kind}'`).join(",")})
  OR (kind='run.requeued' AND json_extract(payload_json,'$.payload.event.nextAttempt') > json_extract(payload_json,'$.payload.event.attempt'))
  OR (kind='span.ended' AND json_extract(payload_json,'$.payload.event.kind') IS 'run'))`;

export function isRunEvidence(record: Pick<TimelineAppend, "payload">): boolean {
  const { payload } = record;
  if (payload.kind === "span") {
    // Older requeues could allocate a new attempt that the durable root alone does not prove.
    if (payload.event.t === "run.requeued") return payload.event.nextAttempt > payload.event.attempt;
    return RunEvidenceKindSchema.safeParse(payload.event.t).success || (payload.event.t === "span.ended" && payload.event.kind === "run");
  }
  return RunEvidenceKindSchema.safeParse(payload.kind).success;
}

/** Proves every predecessor log row in `state` is present, by event id and content, in its log file. */
export function assertPredecessorLogParity(state: DatabaseSync, logs: Readonly<{ timeline: DatabaseSync; dashboard: DatabaseSync }>): void {
  const checks = [
    { table: "timeline_events", source: "SELECT * FROM main.timeline_events WHERE kind<>'operation-confirmed' ORDER BY cursor",
      target: logs.timeline, read: timelineEventFromRow },
    { table: "debug_events", source: "SELECT * FROM main.debug_events ORDER BY cursor", target: logs.dashboard, read: debugEventFromRow },
  ] as const;
  for (const { table, source, target, read } of checks) {
    const copy = target.prepare(`SELECT * FROM ${table} WHERE id=?`);
    for (const raw of state.prepare(source).iterate()) {
      const original = read(raw);
      const mirrored = copy.get(original.eventId);
      if (mirrored === undefined || timelineAppendContent(read(mirrored)) !== timelineAppendContent(original)) {
        throw new Error(`log-database-migration-mismatch: ${table}`);
      }
    }
  }
}

/** Migration 39 moves debug entries out of the timeline into their own table; the change log does not capture it. */
export const DEBUG_EVENTS_MIGRATION = deepFreeze({ version: 39, statements: [
  `CREATE TABLE debug_events (
    cursor INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    workflow TEXT, run_id TEXT, worker_id TEXT, occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL,
    retention_date TEXT NOT NULL, pinned INTEGER NOT NULL CHECK(pinned IN (0,1)),
    payload_json TEXT NOT NULL CHECK(json_valid(payload_json))
  ) STRICT`,
  "CREATE INDEX debug_events_retention_idx ON debug_events(retention_date) WHERE pinned=0",
  `CREATE TRIGGER debug_events_immutable BEFORE UPDATE ON debug_events
    BEGIN SELECT RAISE(ABORT,'debug-event-immutable'); END`,
  `INSERT INTO debug_events(cursor,id,workflow,run_id,worker_id,occurred_at,recorded_at,retention_date,pinned,payload_json)
    SELECT cursor,id,workflow,run_id,worker_id,occurred_at,recorded_at,retention_date,retention_class='protected',payload_json
    FROM timeline_events WHERE kind='debug' ORDER BY cursor`,
  // Debug cursors continue past every cursor the timeline issued, so a diagnostics cursor from before the upgrade still resumes.
  `UPDATE sqlite_sequence SET seq=(SELECT MAX(seq) FROM sqlite_sequence WHERE name IN ('timeline_events','debug_events')) WHERE name='debug_events'`,
  `INSERT INTO sqlite_sequence(name,seq) SELECT 'debug_events',seq FROM sqlite_sequence
    WHERE name='timeline_events' AND NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='debug_events')`,
  // The moved rows leave no change entries: no reader re-validates a row that is no longer in the timeline.
  "DELETE FROM authority_changes WHERE table_name='timeline_events' AND json_extract(row_key,'$[0]') IN (SELECT cursor FROM debug_events)",
  "DROP TRIGGER timeline_events_change_delete",
  "DROP TRIGGER timeline_events_confirmed_retained",
  "DELETE FROM timeline_events WHERE kind='debug'",
  // Same text as the original trigger, so an upgraded store's schema matches a fresh one.
  `CREATE TRIGGER timeline_events_confirmed_retained BEFORE DELETE ON timeline_events
WHEN OLD.retention_class IN ('confirmed-operation','protected') AND NOT EXISTS(SELECT 1 FROM deleted_runs WHERE run_id=OLD.run_id)
BEGIN SELECT RAISE(ABORT,'protected-timeline-owner-deletion-required'); END`,
  ...changeLogTriggers("timeline_events").filter(trigger => trigger.startsWith("CREATE TRIGGER timeline_events_change_delete ")),
] });

function timelineRetentionClass(record: z.infer<typeof TimelineAppendSchema>) {
  if (record.payload.kind === "recovery-activity-started" || record.payload.kind === "recovery-activity-ended") return "protected";
  if (record.payload.kind === "operation-confirmed") return "confirmed-operation";
  if (record.payload.kind === "span" && record.payload.event.t === "span.ended" && ["failed", "interrupted"].includes(record.payload.event.outcome)) return "protected";
  if (record.payload.kind === "checkpoint-recorded" || record.payload.kind === "checkpoint-replayed"
    || (record.payload.kind === "note" && record.payload.note.confirmedAction?.kind === "fact")) return "protected";
  return "ordinary";
}

function timelineBaseColumns(record: z.infer<typeof TimelineAppendSchema>) {
  const operation = record.payload.kind === "operation-confirmed" ? record.payload.facts : undefined;
  return { id: record.eventId, workflow: record.workflow ?? null,
    run_id: record.scope.kind === "run" ? record.scope.runId : null,
    worker_id: record.scope.kind === "worker" ? record.scope.workerId : null,
    kind: record.payload.kind === "span" ? record.payload.event.t : record.payload.kind,
    occurred_at: record.occurredAt, recorded_at: record.recordedAt, retention_date: record.retentionDate,
    retention_class: timelineRetentionClass(record), operation_id: operation?.writeIntentId ?? null,
    operation_generation: operation?.intentGeneration ?? null, confirmed_at: operation?.confirmedAt ?? null, system: operation?.system ?? null };
}

export function timelineEventColumns(record: TimelineEventRecord) {
  return { ...timelineBaseColumns(record), cursor: record.cursor, payload_json: canonicalJsonStringify(record) };
}

/** Offline repair of a store below the log cutover, whose run evidence still lives among its timeline rows. */
export function appendPredecessorTimelineEvent(database: DatabaseSync, input: z.input<typeof TimelineAppendSchema>): void {
  const record = TimelineAppendSchema.parse(input);
  if (!isRunEvidence(record)) throw new Error("predecessor-timeline-append-not-evidence");
  database.prepare(`
    INSERT INTO timeline_events(id,workflow,run_id,worker_id,kind,occurred_at,recorded_at,retention_date,
      retention_class,operation_id,operation_generation,confirmed_at,system,payload_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,json_set(?,'$.cursor',COALESCE((SELECT seq FROM sqlite_sequence WHERE name='timeline_events'),0)+1))
  `).run(...Object.values(timelineBaseColumns(record)), canonicalJsonStringify(record));
}

export type LogPruning = Readonly<{ timelineBefore?: string; debugBefore?: string }>;

interface TimelineRepositoryPorts {
  /** The archived history's cursor span below this store's own evidence cursors. */
  cursorOffset?(): number;
  database: DatabaseSync;
  /** Hands a log row to the log writer once the enclosing state transaction commits; a rolled-back transaction logs nothing. */
  publishLog?: (record: TimelineAppend, required?: boolean) => void;
  publishPrune?: (pruning: LogPruning) => void;
  assertDebugAppend?: () => void;
  /** Must use the owning connection's authority transaction and generation accounting. */
  mutate<T>(work: () => Readonly<{ result: T; changes: number }>): T;
  read<T>(work: () => T): T;
  assertOwner(record: TimelineEventRecord | TimelineAppend, appending: boolean): void;
}

const sequenceCursor = "COALESCE((SELECT seq FROM sqlite_sequence WHERE name='run_evidence'),0)";

/**
 * Run evidence lives in `state.db`; every other record is handed to the log writer, which alone writes `timeline.db`
 * and `dashboard.db`. Evidence is also handed on, so Logs shows it beside the notes and spans.
 */
export function createTimelineRepository(ports: TimelineRepositoryPorts): TimelineRepository {
  const { database } = ports;
  const statements = new Map<string, StatementSync>();
  const prepare = (sql: string): StatementSync => {
    const existing = statements.get(sql);
    if (existing !== undefined) return existing;
    const statement = database.prepare(sql);
    statements.set(sql, statement);
    return statement;
  };
  const evidenceRow = (id: string, owner: string | null = null) => {
    const [row, duplicate] = prepare("SELECT * FROM run_evidence WHERE id=? AND (? IS NULL OR run_id=?) LIMIT 2").all(id, owner, owner);
    if (duplicate !== undefined) throw new Error("isolated-history-event-owner-required");
    return row === undefined ? undefined : timelineEventFromRow(row);
  };
  return Object.freeze({
    withReadSnapshot: <T>(read: () => T): T => ports.read(read),
    get: (eventId: string, runId?: string) => ports.read(() => evidenceRow(EventIdSchema.parse(eventId), RunIdSchema.optional().parse(runId))),
    append(input: unknown) {
      const parsed = TimelineAppendSchema.safeParse(input);
      if (!parsed.success) throw new Error("timeline-event-invalid");
      const record = parsed.data;
      if (record.payload.kind === "debug") ports.assertDebugAppend?.();
      const content = canonicalJsonStringify(record);
      if (Buffer.byteLength(content, "utf8") > 256 * 1024) throw new Error("timeline-event-size-exceeded");
      if (!isRunEvidence(record)) {
        ports.read(() => ports.assertOwner(record, true));
        if (ports.publishLog === undefined) throw new Error("log-publisher-unavailable");
        ports.publishLog(record, true);
        return { state: "queued" as const };
      }
      return ports.mutate<ReturnType<TimelineRepository["append"]>>(() => {
        const existing = evidenceRow(record.eventId);
        if (existing !== undefined) {
          if (timelineAppendContent(existing) !== content) throw new Error("timeline-event-identity-conflict");
          ports.assertOwner(existing, false);
          return { result: { state: "existing" as const, record: existing }, changes: 0 };
        }
        ports.assertOwner(record, true);
        // SQLite assigns both the cursor and its authenticated JSON mirror from its AUTOINCREMENT sequence.
        const raw = prepare(`
          INSERT INTO run_evidence(id,workflow,run_id,worker_id,kind,occurred_at,recorded_at,retention_date,
            retention_class,operation_id,operation_generation,confirmed_at,system,payload_json)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,json_set(?,'$.cursor',${sequenceCursor}+1)) RETURNING *
        `).get(...Object.values(timelineBaseColumns(record)), content);
        const stored = timelineEventFromRow(raw);
        if (stored.payload.kind !== "operation-confirmed") ports.publishLog?.(record);
        return { result: { state: "inserted" as const, record: stored }, changes: 1 };
      });
    },
    page(input: z.input<typeof TimelinePageRequestSchema>) {
      const request = TimelinePageRequestSchema.parse(input);
      const predicates = ["cursor > ?"];
      const bindings: (string | number)[] = [request.after];
      if (request.through !== undefined) { predicates.push("cursor <= ?"); bindings.push(request.through); }
      if (request.runId !== undefined) { predicates.push("run_id = ?"); bindings.push(request.runId); }
      if (request.workflow !== undefined) { predicates.push("workflow = ?"); bindings.push(request.workflow); }
      if (request.spanTypes !== undefined) {
        predicates.push(`kind IN (${request.spanTypes.map(() => "?").join(",")})`);
        bindings.push(...request.spanTypes);
      }
      return ports.read(() => Object.freeze(prepare(`SELECT * FROM run_evidence WHERE ${predicates.join(" AND ")} ORDER BY cursor LIMIT ?`)
        .all(...bindings, request.limit).map(timelineEventFromRow)));
    },
    highWaterMark() {
      return ports.read(() => HighWaterMarkSchema.parse(prepare(`SELECT ${sequenceCursor} AS cursor`).get()).cursor
        + (ports.cursorOffset?.() ?? 0));
    },
    pruneLogs(pruning: LogPruning) {
      ports.publishPrune?.({ ...(pruning.timelineBefore === undefined ? {} : { timelineBefore: z.iso.date().parse(pruning.timelineBefore) }),
        ...(pruning.debugBefore === undefined ? {} : { debugBefore: z.iso.date().parse(pruning.debugBefore) }) });
    },
  });
}
