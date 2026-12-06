import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { LOG_DATABASE_CUTOVER_AUTHORITY_SCHEMA_VERSION } from "../../../../models/config/authority-schema-versions.js";
import { TimelineEventRecordSchema, timelineAppendContent, type TimelineEventRecord } from "../../../../models/events/timeline.js";
import type { DeletedRunRecord } from "../../../../models/run/deleted-run.js";
import type { RunRecord } from "../../../../models/run/record.js";
import { RunIdSchema } from "../../../../rules/identity/ids.js";
import { WriteAttemptRecordSchema, type WriteAttemptRecord } from "../../../../rules/write-safety/write-safety.js";
import { requireRuntimeAdmission } from "../../admission/admission-identity.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import { inspectionTableNames, readIntPragma } from "../authority-connection.js";
import type { EarlierRunEvents } from "../authority-repositories.js";
import { INSPECTED_TIMELINE_KINDS, readRunPages } from "../authority-run-evidence.js";
import { inspectAuthorityReadIdentityReadOnly, withDirectReaderAdmission } from "../authority-stopped-reads.js";
import { deletedRunFromRow } from "../deleted-run-row.js";
import { AUTHORITY_APPLICATION_ID, OPENABLE_AUTHORITY_SCHEMA_VERSIONS, migrationTableNames } from "../migrations.js";
import { nativeOrdinaryRecordFromRow } from "../native-record-row.js";
import { withAuthorityDatabaseReadOnly } from "../readonly-authority-snapshot.js";
import { runRecordFromRow } from "../run-record-row.js";
import { TimelineRecordError, timelineEventFromRow } from "../timeline-repository.js";

type RecoveryEvidence = Readonly<{
  runs: readonly Readonly<{ runId: RunRecord["envelope"]["runId"]; workflow: string; traceId: string; version: number;
    possibleExternalWrite: boolean; attemptIds: readonly string[]; confirmations: readonly string[] }>[];
  deleted: readonly DeletedRunRecord[];
}>;
type VisitedTimeline = Readonly<{ confirmationsByRun: Map<string, string[]>; fenced: Set<string> }>;

function noteRecoveryEvent(record: TimelineEventRecord, { confirmationsByRun, fenced }: VisitedTimeline): void {
  if (record.payload.kind === "operation-confirmed" && record.scope.kind === "run") {
    const digest = createHash("sha256").update(timelineAppendContent(record)).digest("hex");
    const owned = confirmationsByRun.get(record.scope.runId);
    if (owned === undefined) confirmationsByRun.set(record.scope.runId, [digest]);
    else owned.push(digest);
  } else if (record.payload.kind === "span" && record.payload.event.t === "transaction.fenced") fenced.add(record.payload.event.runId);
}

function visitTimelinePages(database: DatabaseSync, visit: (record: TimelineEventRecord, earlier: EarlierRunEvents) => void): VisitedTimeline {
  const metrics = z.object({ largest: z.number().int().nonnegative() }).parse(
    database.prepare(`SELECT COALESCE(max(length(CAST(payload_json AS BLOB))),0) AS largest FROM run_evidence WHERE ${INSPECTED_TIMELINE_KINDS}`).get());
  if (metrics.largest > 256 * 1024) throw new TimelineRecordError("timeline-doctor-event-limit-exceeded: 262144 bytes");
  // Confirmations survive ordinary retention. Compare their immutable content,
  // independently of mutable run versions and database-local delivery cursors.
  const confirmationsByRun = new Map<string, string[]>();
  const fenced = new Set<string>();
  const visited: VisitedTimeline = { confirmationsByRun, fenced };
  const page = database.prepare(`SELECT * FROM run_evidence WHERE cursor > ? AND ${INSPECTED_TIMELINE_KINDS} ORDER BY cursor LIMIT 500`);
  const runPage = database.prepare(`SELECT * FROM run_evidence WHERE run_id = ? AND cursor > ? AND cursor < ?
        AND kind <> 'run.queued' AND ${INSPECTED_TIMELINE_KINDS} ORDER BY cursor LIMIT 500`);
  const earlier: EarlierRunEvents = (runId, before, each) => {
    for (let after = 0; ;) {
      const rows = runPage.all(runId, after, before);
      for (const raw of rows) {
        const record = timelineEventFromRow(raw);
        after = record.cursor;
        each(record);
      }
      if (rows.length < 500) return;
    }
  };
  for (let after = 0; ;) {
    const rows = page.all(after);
    for (const raw of rows) {
      const record = timelineEventFromRow(raw);
      after = record.cursor;
      noteRecoveryEvent(record, visited);
      visit(record, earlier);
    }
    if (rows.length < 500) break;
  }
  return visited;
}

function readRecoveryEvidence(database: DatabaseSync, { confirmationsByRun, fenced }: VisitedTimeline): RecoveryEvidence {
  const attempts = database.prepare("SELECT * FROM write_attempts").all().map((row) =>
    WriteAttemptRecordSchema.parse(nativeOrdinaryRecordFromRow("write_attempts", row)));
  const attemptsByRun = new Map<string, WriteAttemptRecord[]>();
  for (const attempt of attempts) {
    const owned = attemptsByRun.get(attempt.runId);
    if (owned === undefined) attemptsByRun.set(attempt.runId, [attempt]);
    else owned.push(attempt);
  }
  const runs = Array.from(readRunPages(database), (raw) => {
    const run = runRecordFromRow(raw);
    const owned = attemptsByRun.get(run.envelope.runId) ?? [];
    return { runId: run.envelope.runId, workflow: run.envelope.workflow, traceId: run.envelope.traceId,
      version: run.version, possibleExternalWrite: owned.length > 0 || fenced.has(run.envelope.runId),
      attemptIds: owned.map((attempt) => attempt.writeAttemptId),
      confirmations: confirmationsByRun.get(run.envelope.runId) ?? [] };
  });
  const deleted = database.prepare("SELECT * FROM deleted_runs").all().map((row) => deletedRunFromRow(row).receipt);
  return { runs, deleted };
}

type TimelineInspection = Readonly<{
  admission: RuntimeAdmission;
  path: string;
  visit: (record: TimelineEventRecord, earlier: EarlierRunEvents) => void;
  busyTimeoutMs: number;
  includeRecoveryEvidence: boolean;
}>;

export function inspectTimelineReadOnly({ admission, path, visit, busyTimeoutMs, includeRecoveryEvidence }: TimelineInspection) {
  requireRuntimeAdmission(admission).checks.assertReadOnlyAuthorityDatabase(path);
  let visited = false;
  let recoveryEvidence: RecoveryEvidence | undefined;
  const identity = withDirectReaderAdmission(admission, () => inspectAuthorityReadIdentityReadOnly(path, busyTimeoutMs, (database) => {
    const timeline = visitTimelinePages(database, visit);
    visited = true;
    if (!includeRecoveryEvidence) return;
    recoveryEvidence = readRecoveryEvidence(database, timeline);
  }));
  if (!visited || (includeRecoveryEvidence && recoveryEvidence === undefined)) throw new Error("timeline-read-snapshot-missing");
  return { ...identity, recoveryEvidence };
}

function assertPreservedShape(database: DatabaseSync): number {
  if (readIntPragma(database, "application_id") !== AUTHORITY_APPLICATION_ID) throw new TimelineRecordError("preserved authority is not the HR authority store");
  const version = readIntPragma(database, "user_version");
  if (!OPENABLE_AUTHORITY_SCHEMA_VERSIONS.includes(version)) throw new TimelineRecordError(`preserved authority schema ${String(version)} is not openable`);
  const names = inspectionTableNames(database), expected = [...migrationTableNames(version)].sort();
  if (names.length !== expected.length || expected.some((name, index) => names[index] !== name)) {
    throw new TimelineRecordError(`preserved authority tables do not match schema ${String(version)}`);
  }
  return version;
}

function byRun(rows: readonly Readonly<{ runId: string; value: string }>[]) {
  const owned = new Map<string, string[]>();
  for (const { runId, value } of rows) owned.set(runId, [...owned.get(runId) ?? [], value]);
  return owned;
}

function preservedConfirmation(raw: unknown, version: number) {
  let parsed: ReturnType<typeof TimelineEventRecordSchema.safeParse>;
  try { parsed = TimelineEventRecordSchema.safeParse(JSON.parse(z.object({ payload_json: z.string() }).parse(raw).payload_json)); }
  catch { throw new TimelineRecordError(`preserved confirmation unreadable at schema ${String(version)}`); }
  if (!parsed.success) throw new TimelineRecordError(`preserved confirmation unreadable at schema ${String(version)}`);
  const record = parsed.data;
  return record.scope.kind === "run"
    ? [{ runId: record.scope.runId, value: createHash("sha256").update(timelineAppendContent(record)).digest("hex") }] : [];
}

/** Recovery evidence of a preserved suspect at any openable schema, from columns every such schema has. */
export function inspectPreservedRecoveryEvidenceReadOnly(admission: RuntimeAdmission, path: string, busyTimeoutMs: number) {
  return withAuthorityDatabaseReadOnly(admission, path, (database) => {
    const version = assertPreservedShape(database);
    const attempts = byRun(database.prepare("SELECT id, run_id FROM write_attempts ORDER BY id").all().map((raw) => {
      const row = z.object({ id: z.string(), run_id: z.string() }).parse(raw);
      return { runId: row.run_id, value: row.id };
    }));
    // Same digest as the current side: parsed record content without its database-local cursor.
    const evidence = version >= LOG_DATABASE_CUTOVER_AUTHORITY_SCHEMA_VERSION ? "run_evidence" : "timeline_events";
    const confirmations = byRun(database.prepare(`SELECT payload_json FROM ${evidence} WHERE kind='operation-confirmed' ORDER BY cursor`).all()
      .flatMap((raw) => preservedConfirmation(raw, version)));
    const fenced = new Set(database.prepare(`SELECT json_extract(payload_json,'$.payload.event.runId') AS run_id FROM ${evidence} WHERE kind='transaction.fenced'`)
      .all().map((raw) => z.object({ run_id: z.string() }).parse(raw).run_id));
    const runs = database.prepare("SELECT id, workflow, trace_id, version FROM runs ORDER BY id").all().map((raw) => {
      const row = z.object({ id: RunIdSchema, workflow: z.string(), trace_id: z.string(), version: z.number().int() }).parse(raw);
      const attemptIds = attempts.get(row.id) ?? [];
      return { runId: row.id, workflow: row.workflow, traceId: row.trace_id, version: row.version,
        possibleExternalWrite: attemptIds.length > 0 || fenced.has(row.id), attemptIds, confirmations: confirmations.get(row.id) ?? [] };
    });
    return { runs };
  }, busyTimeoutMs);
}
