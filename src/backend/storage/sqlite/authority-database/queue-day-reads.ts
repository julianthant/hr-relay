import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { CHANGE_LOG_TABLE, RUN_REFERENCES_TABLE } from "../../../../models/config/authority.js";
import { isQueueTopLevel } from "../../../../models/dashboard/queue-parent.js";
import { RunEnvelopeSchema } from "../../../../models/run/envelope.js";
import type { RunRecord } from "../../../../models/run/record.js";
import { ItemIdSchema, RunIdSchema, WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import type { DelegationAuthenticationMemo } from "../delegation-authority.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import { deletedRunFromRow } from "../deleted-run-row.js";
import { runRecordFromRow } from "../run-record-row.js";
import type { readAppSettings } from "../settings-storage.js";

type QueueChangePosition = Readonly<{ changeLogSeq: number; schemaCookie: number }>;
type QueueReadState = {
  parents?: Readonly<{ position: QueueChangePosition; parents: DelegationAuthenticationMemo["parents"] }>;
};

export type QueueDayReadConnection = Readonly<{
  state: QueueReadState;
  prepare: DatabaseSync["prepare"];
  mode(): "authority" | "projection" | "read" | undefined;
  readSnapshot<T>(read: () => T): T;
  authorityReadSnapshot<T>(read: () => T): T;
  validateExternalSources(): void;
  highWater(): number;
  readSettings(): ReturnType<typeof readAppSettings>;
  calendarIntervalClear(from: number, through: number): boolean;
  readCounts(from: string, to: string): ReadonlyMap<string, number>;
  runDayIndex(): string;
  readParents: AuthorityRepositories["dependencies"]["parents"];
  snapshotMemo(): Pick<DelegationAuthenticationMemo, "parents"> | undefined;
  changeReaderAvailable(): boolean;
  capturedPosition(): QueueChangePosition;
}>;

export type QueueDayObservation = Readonly<{
  through: number;
  retryConfigFingerprint: string | undefined;
  runIds: readonly string[];
  workerIds: readonly string[];
  relationships: readonly { runId: string; parentId: string | null; workflowId: string; itemId: string; day: string }[];
  month: { from: string; to: string; counts: readonly { day: string; count: number }[] };
}>;

type QueueDayCheckResult =
  | { through: number; kind: "full"; retryConfigFingerprint: string | undefined }
  | { through: number; kind: "unchanged" }
  | { through: number; kind: "runs"; runIds: readonly string[]; dayRunIds: readonly string[]; countDays: readonly string[] };

const SHARED_CHANGE_SQL = `WITH changed_runs(id) AS (
          SELECT DISTINCT json_extract(row_key,'$[0]') FROM ${CHANGE_LOG_TABLE} WHERE seq > ? AND table_name = 'runs'
        ), new_journal_rows(table_name,row_key) AS (
          SELECT table_name,row_key FROM ${CHANGE_LOG_TABLE}
          WHERE seq > ? AND op='insert' AND table_name IN ('commands','command_audits')
        ),
        observed_runs(id) AS (SELECT value FROM json_each(?)),
        observed_workers(id) AS (SELECT value FROM json_each(?))
        SELECT 1 FROM ${CHANGE_LOG_TABLE} change WHERE seq > ? AND (
        table_name IN ('run_batches','run_delegations','delegation_dependencies','run_checkpoints',
          'gate_results','run_failures','run_receipts','write_intents','write_attempts','dryrun_results',
          'worker_pools','worker_slots','auth_leases','ocr_review_revisions','ocr_approved_snapshots','ocr_source_uploads')
        OR (table_name = 'run_results' AND (
          NOT EXISTS (SELECT 1 FROM json_each(change.keys_json) WHERE value LIKE 'run:%')
          OR EXISTS (SELECT 1 FROM json_each(change.keys_json) WHERE value LIKE 'run:%' AND substr(value,5) NOT IN (SELECT id FROM changed_runs))
        ))
        OR (table_name = 'deleted_runs' AND (json_extract(row_key,'$[0]') NOT IN (SELECT id FROM changed_runs)
          OR json_extract(row_key,'$[0]') NOT IN (SELECT id FROM observed_runs)))
        OR (table_name IN ('commands','command_audits') AND (
          op = 'delete'
          OR EXISTS (SELECT 1 FROM json_each(change.keys_json) key
            LEFT JOIN commands command ON command.id = substr(key.value, length('command:') + 1)
            WHERE key.value LIKE 'command:%' AND (
              command.target_id IN (SELECT id FROM observed_runs)
              OR (command.family = 'start' AND json_extract(command.outcome_json,'$.result.code') = 'RUN_START_FAILED')
              OR (command.family = 'application' AND json_extract(command.request_json, '$.type') = 'pause-all-and-quit')
              OR (command.family = 'run-lifecycle' AND json_extract(command.request_json, '$.operation') = 'application-admission')
            ))
          OR EXISTS (SELECT 1 FROM ${RUN_REFERENCES_TABLE} reference
            WHERE reference.table_name = change.table_name AND reference.row_key = change.row_key
              AND reference.run_id IN (SELECT id FROM observed_runs))
        ) AND NOT (op <> 'delete' AND (table_name,row_key) IN (SELECT table_name,row_key FROM new_journal_rows)
          AND (SELECT count(DISTINCT value) FROM json_each(change.keys_json) WHERE value LIKE 'command:%') = 1
          AND NOT EXISTS (SELECT 1 FROM ${RUN_REFERENCES_TABLE} ref WHERE ref.table_name = change.table_name
            AND ref.row_key = change.row_key AND ref.run_id NOT IN (SELECT id FROM changed_runs))
          AND EXISTS (SELECT 1 FROM json_each(change.keys_json) key JOIN commands c ON key.value = 'command:' || c.id
            WHERE (c.family = 'run' AND json_extract(c.request_json,'$.type') = 'rename'
                AND json_extract(c.request_json,'$.target.runId') IN (SELECT id FROM changed_runs))
              OR (c.family = 'run-lifecycle' AND json_extract(c.request_json,'$.operation') IN ('transition','delete')
                AND json_extract(c.request_json,'$.request.runId') IN (SELECT id FROM changed_runs))
        )))
        OR (table_name = 'run_state_facts' AND EXISTS (
          SELECT 1 FROM json_each(change.keys_json) key
          WHERE (key.value IN (SELECT 'run:' || id FROM observed_runs)
              AND NOT (change.op = 'delete' AND substr(key.value,5) IN (SELECT id FROM changed_runs)))
            OR key.value IN (SELECT 'worker:' || id FROM observed_workers)
        ))
      ) LIMIT 1`;
const RELATED_CHANGE_SQL = `WITH RECURSIVE changed(id) AS (
          SELECT DISTINCT json_extract(row_key, '$[0]') FROM ${CHANGE_LOG_TABLE} WHERE seq > ? AND table_name = 'runs'
        ), ancestry(id) AS (
          SELECT id FROM changed
          UNION
          SELECT runs.parent_id FROM ancestry JOIN runs ON runs.id = ancestry.id WHERE runs.parent_id IS NOT NULL
        )
        SELECT 1 FROM ancestry JOIN json_each(?) observed ON observed.value = ancestry.id
        UNION ALL
        SELECT 1 FROM changed JOIN runs ON runs.id = changed.id WHERE runs.local_day = ? OR EXISTS (
          SELECT 1 FROM json_each(?) item WHERE runs.workflow = json_extract(item.value, '$.workflowId')
            AND runs.item_id = json_extract(item.value, '$.itemId')
        ) LIMIT 1`;
const FAMILY_CHANGE_SQL = `WITH RECURSIVE live(id,parent,workflow,item) AS NOT MATERIALIZED (
          SELECT id,parent_id,workflow,item_id FROM runs
        ), prior(id,parent,workflow,item) AS MATERIALIZED (
          SELECT json_extract(value,'$.runId'),json_extract(value,'$.parentId'),
            json_extract(value,'$.workflowId'),json_extract(value,'$.itemId') FROM json_each(?)
        ), changed(id) AS (
          SELECT DISTINCT json_extract(row_key,'$[0]') FROM ${CHANGE_LOG_TABLE} WHERE seq > ? AND table_name = 'runs'
        ), family(id) AS (
          SELECT id FROM changed
          UNION SELECT f.parent FROM family a JOIN live f ON f.id=a.id WHERE f.parent IS NOT NULL
          UNION SELECT f.parent FROM family a JOIN prior f ON f.id=a.id WHERE f.parent IS NOT NULL
          UNION SELECT f.id FROM family a JOIN live f ON f.parent=a.id
          UNION SELECT f.id FROM family a JOIN prior f ON f.parent=a.id
        ), affected(id) AS (
          SELECT id FROM family
          UNION SELECT f.parent FROM affected a JOIN live f ON f.id=a.id WHERE f.parent IS NOT NULL
          UNION SELECT f.parent FROM affected a JOIN prior f ON f.id=a.id WHERE f.parent IS NOT NULL
          UNION SELECT f.id FROM affected a JOIN live f ON f.parent=a.id
          UNION SELECT f.id FROM affected a JOIN prior f ON f.parent=a.id
          UNION SELECT p.id FROM affected a JOIN live f ON f.id=a.id CROSS JOIN live p ON p.workflow=f.workflow AND p.item=f.item
          UNION SELECT p.id FROM affected a JOIN prior f ON f.id=a.id CROSS JOIN live p ON p.workflow=f.workflow AND p.item=f.item
          UNION SELECT p.id FROM affected a JOIN live f ON f.id=a.id CROSS JOIN prior p ON p.workflow=f.workflow AND p.item=f.item
          UNION SELECT p.id FROM affected a JOIN prior f ON f.id=a.id CROSS JOIN prior p ON p.workflow=f.workflow AND p.item=f.item
        ) SELECT affected.id, runs.local_day, affected.id IN (SELECT id FROM family) AS count_family
          FROM affected LEFT JOIN runs ON runs.id=affected.id`;

function retryConfigFingerprint(connection: Pick<QueueDayReadConnection, "readSettings">): string | undefined {
  const settings = connection.readSettings();
  const active = settings?.active;
  if (active == null || settings?.saved != null && (settings.saved.revision !== active.settingsRevision
    || settings.saved.settingsFingerprint !== active.settingsFingerprint)) return undefined;
  return active.configFingerprint;
}

type ChangeReads = Pick<QueueDayReadConnection, "prepare" | "readSettings" | "calendarIntervalClear" | "readCounts" | "runDayIndex">;

function settingsChangeResult(connection: ChangeReads, previous: QueueDayObservation, through: number): QueueDayCheckResult | undefined {
  const settingsChange = connection.prepare(`SELECT op, table_name FROM ${CHANGE_LOG_TABLE}
        WHERE seq > ? AND table_name IN ('settings','settings_snapshots')
        ORDER BY (table_name = 'settings_snapshots' AND op <> 'insert') DESC LIMIT 1`).get(previous.through);
  if (settingsChange !== undefined) {
    const fingerprint = retryConfigFingerprint(connection);
    if (fingerprint === undefined || fingerprint !== previous.retryConfigFingerprint
      || settingsChange.table_name === "settings_snapshots" && settingsChange.op !== "insert") {
      return { through, kind: "full", retryConfigFingerprint: fingerprint };
    }
    if (connection.calendarIntervalClear(previous.through, through)) return { through, kind: "unchanged" };
  }
  return undefined;
}

function sharedQueueDayChange(connection: ChangeReads, previous: QueueDayObservation, through: number): boolean {
  const retained = z.object({ count: z.number().int().nonnegative() }).parse(
    connection.prepare(`SELECT count(*) AS count FROM ${CHANGE_LOG_TABLE} WHERE seq > ?`).get(previous.through));
  if (retained.count !== through - previous.through) return true;

  const sharedChange = connection.prepare(SHARED_CHANGE_SQL).get(previous.through, previous.through, JSON.stringify(previous.runIds),
    JSON.stringify(previous.workerIds), previous.through);
  return sharedChange !== undefined;
}

function readChangedQueueDay(
  connection: ChangeReads, day: string, previous: QueueDayObservation, through: number,
): QueueDayCheckResult {
  const full = () => ({ through, kind: "full" as const, retryConfigFingerprint: retryConfigFingerprint(connection) });
  const changedRuns = connection.prepare(`SELECT 1 FROM ${CHANGE_LOG_TABLE}
        WHERE seq > ? AND table_name = 'runs' LIMIT 1`).get(previous.through);
  if (changedRuns === undefined) return { through, kind: "unchanged" };
  const relationships = JSON.stringify(previous.relationships);
  const relatedChange = connection.prepare(RELATED_CHANGE_SQL).get(previous.through, JSON.stringify(previous.runIds), day, relationships);
  if (relatedChange === undefined) {
    const { from, to, counts } = previous.month;
    const current = connection.readCounts(from, to);
    if (current.size === counts.length && counts.every(entry => current.get(entry.day) === entry.count)) return { through, kind: "unchanged" };
  }

  const unknown = connection.prepare(`SELECT 1 FROM ${CHANGE_LOG_TABLE}
        WHERE seq > ? AND table_name = 'runs' GROUP BY row_key
        HAVING min(CASE op WHEN 'insert' THEN seq END) IS NOT min(seq)
          AND json_extract(row_key,'$[0]') NOT IN (SELECT json_extract(value,'$.runId') FROM json_each(?))
        LIMIT 1`).get(previous.through, relationships);
  if (unknown !== undefined) return full();
  const familySql = connection.runDayIndex() === "" ? FAMILY_CHANGE_SQL.replace("AS NOT MATERIALIZED", "AS MATERIALIZED") : FAMILY_CHANGE_SQL;
  const rows = connection.prepare(familySql).all(relationships, previous.through);
  const affected = z.array(z.strictObject({ id: RunIdSchema, local_day: z.iso.date().nullable(), count_family: z.union([z.literal(0), z.literal(1)]) })).parse(rows);
  const family = new Set<string>(affected.filter(row => row.count_family === 1).map(row => row.id));
  const countDays = new Set(previous.relationships.filter(row => family.has(row.runId)).map(row => row.day));
  for (const row of affected) if (row.local_day !== null && family.has(row.id)) countDays.add(row.local_day);
  return { through, kind: "runs", countDays: [...countDays], runIds: affected.map(row => row.id), dayRunIds: affected.filter(row => row.local_day === day).map(row => row.id) };
}

export function checkQueueDaySources(
  connection: ChangeReads & Pick<QueueDayReadConnection, "mode" | "readSnapshot" | "validateExternalSources" | "highWater">,
  day: string, previous?: number | QueueDayObservation,
): QueueDayCheckResult | undefined {
  if (connection.mode() === "authority" || connection.mode() === "projection") return undefined;
  return connection.readSnapshot(() => {
    connection.validateExternalSources();
    const through = connection.highWater();
    const full = () => ({ through, kind: "full" as const, retryConfigFingerprint: retryConfigFingerprint(connection) });
    if (previous === undefined) return full();
    if (typeof previous === "number") return through === previous ? { through, kind: "unchanged" }
      : { through, kind: "full", retryConfigFingerprint: undefined };
    if (through === previous.through) return { through, kind: "unchanged" };
    const settingsChange = settingsChangeResult(connection, previous, through);
    if (settingsChange !== undefined) return settingsChange;
    if (sharedQueueDayChange(connection, previous, through)) return full();
    return readChangedQueueDay(connection, day, previous, through);
  });
}

export function listQueueItemAttempts(
  connection: Pick<QueueDayReadConnection, "prepare" | "authorityReadSnapshot" | "validateExternalSources">,
  day: string, input: unknown,
): readonly RunRecord[] {
  const selectedDay = z.iso.date().parse(day);
  const items = z.array(z.strictObject({ workflowId: WorkflowIdSchema, itemId: ItemIdSchema })).parse(input);
  return connection.authorityReadSnapshot(() => {
    connection.validateExternalSources();
    return connection.prepare(`SELECT runs.* FROM json_each(?) selected
        JOIN runs ON runs.workflow=json_extract(selected.value,'$.workflowId')
          AND runs.item_id=json_extract(selected.value,'$.itemId')
          AND runs.local_day=?
        ORDER BY runs.workflow,runs.item_id,runs.enqueued_at,runs.id`).all(JSON.stringify(items), selectedDay).map(runRecordFromRow);
  });
}

export function readQueueDayCounts(
  connection: Pick<QueueDayReadConnection, "prepare" | "readSnapshot" | "validateExternalSources" | "runDayIndex" | "readParents">,
  fromDay: string, toDay: string,
) {
  const date = z.iso.date();
  const from = date.parse(fromDay), to = date.parse(toDay);
  if (from > to) throw new Error("queue-day-count-range-invalid");
  const countRow = z.strictObject({ day: date, count: z.number().int().positive() });
  const memberRow = z.strictObject({ id: RunIdSchema, parent_id: RunIdSchema, day: date, envelope_json: z.string() });
  return connection.readSnapshot(() => {
    connection.validateExternalSources();
    const counts = new Map(connection.prepare(`SELECT local_day AS day,count(*) AS count FROM runs ${connection.runDayIndex()}
        WHERE local_day BETWEEN ? AND ? AND parent_id IS NULL GROUP BY local_day`).all(from, to)
      .map(raw => { const { day, count } = countRow.parse(raw); return [day, count] as const; }));
    const members = connection.prepare(`SELECT id,parent_id,local_day AS day,envelope_json FROM runs ${connection.runDayIndex()}
        WHERE local_day BETWEEN ? AND ? AND parent_id IS NOT NULL`).all(from, to).map(raw => {
      const row = memberRow.parse(raw);
      const envelope = RunEnvelopeSchema.parse(JSON.parse(row.envelope_json));
      if (envelope.runId !== row.id || envelope.parent?.runId !== row.parent_id) throw new Error("queue-parent-source-unavailable");
      return { day: row.day, envelope };
    });
    const parents = connection.readParents(members.map(({ envelope }) => envelope));
    for (const { day, envelope } of members) {
      const parent = parents.get(envelope.runId);
      if (parent === undefined) throw new Error("queue-parent-source-unavailable");
      if (isQueueTopLevel({ parent })) counts.set(day, (counts.get(day) ?? 0) + 1);
    }
    return counts;
  });
}

export function listItemAttemptHistorySources(
  connection: Pick<QueueDayReadConnection, "prepare" | "authorityReadSnapshot">, input: unknown,
) {
  const request=z.strictObject({workflow:WorkflowIdSchema,itemId:ItemIdSchema,sourceLimit:z.number().int().min(1).max(501)}).parse(input);
  return connection.authorityReadSnapshot(()=>{
    const countFor=(table:"runs"|"deleted_runs")=>z.strictObject({count:z.number().int().nonnegative()}).parse(
      connection.prepare(`SELECT count(*) AS count FROM ${table} WHERE workflow=? AND item_id=?`).get(request.workflow,request.itemId)).count;
    const live=connection.prepare("SELECT * FROM runs WHERE workflow=? AND item_id=? ORDER BY attempt,id LIMIT ?")
      .all(request.workflow,request.itemId,request.sourceLimit).map(runRecordFromRow);
    const deleted=connection.prepare("SELECT * FROM deleted_runs WHERE workflow=? AND item_id=? ORDER BY attempt,run_id LIMIT ?")
      .all(request.workflow,request.itemId,request.sourceLimit).map(row=>deletedRunFromRow(row).receipt);
    return Object.freeze({counts:Object.freeze({live:countFor("runs"),deleted:countFor("deleted_runs")}),
      live:Object.freeze(live),deleted:Object.freeze(deleted)});
  });
}

export function withDashboardQueueRead<T>(
  connection: Pick<QueueDayReadConnection, "state" | "authorityReadSnapshot" | "validateExternalSources" | "snapshotMemo" | "changeReaderAvailable" | "capturedPosition" | "calendarIntervalClear">,
  read: () => T,
): T {
  return connection.authorityReadSnapshot(() => {
    connection.validateExternalSources();
    const memo = connection.snapshotMemo();
    if (memo === undefined || !connection.changeReaderAvailable()) return read();
    const position = connection.capturedPosition(), previous = connection.state.parents;
    if (previous?.position.schemaCookie === position.schemaCookie
      && connection.calendarIntervalClear(previous.position.changeLogSeq, position.changeLogSeq)) memo.parents = previous.parents;
    const result = read();
    connection.state.parents = { position, parents: memo.parents };
    return result;
  });
}
