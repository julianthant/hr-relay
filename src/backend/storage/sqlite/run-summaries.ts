import { runIndex } from "./isolated-history-store.js";
import { CURRENT_RUN_SETTLEMENT_SQL } from "./run-settlement-row.js";
import { nativeOrdinaryRecordFromRow } from "./native-record-row.js";
import { assertRunStateFactOwner, runStateFactFromRow } from "./run-state-facts.js";
import { failureResolutionFromRow } from "./failure-resolution.js";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { z } from "zod";
import { CalendarStoreQuerySchema, CalendarWireSchema } from "../../../models/dashboard/calendar.js";
import { searchPartitionDay } from "../../../models/dashboard/search-calendar.js";
import { QueueStatusSchema } from "../../../models/dashboard/projection.js";
import { RunStateSchema, type RunRecord } from "../../../models/run/record.js";
import { RunEnvelopeSchema } from "../../../models/run/envelope.js";
import { PositiveIntSchema, RunIdSchema, WorkflowIdSchema } from "../../../rules/identity/ids.js";
import { RunSummarySourceSchema, SummaryQuerySchema, type DelegationWaitState } from "../../../models/run/summary.js";
import { deriveRunStatus } from "../../../rules/runs/run-status.js";
import { isQueueTopLevel, type QueueParent } from "../../../models/dashboard/queue-parent.js";
import { DependencyRecordSchema } from "../../../rules/workflow/dependencies.js";
import { deriveRunSummary } from "../../../rules/runs/summary-derivation.js";
import { runRecordFromRow } from "./run-record-row.js";

export const RunSummaryQuerySchema = SummaryQuerySchema.extend({
  state: RunStateSchema.optional(), status: QueueStatusSchema.optional(),
  topLevel: z.boolean().optional(), sessionId: z.string().uuid().optional(),
}).refine(query => query.fromDay === undefined || query.toDay === undefined || query.fromDay <= query.toDay,
  { message: "run-summary-range-invalid" });
export type RunSummaryQuery = z.infer<typeof RunSummaryQuerySchema>;

export function createRunSummaries(database: DatabaseSync, waitState: (run: RunRecord) => DelegationWaitState | null,
  parentage: (envelopes: readonly RunRecord["envelope"][]) => ReadonlyMap<string, QueueParent | null>) {
  const cache = new Map<string, StatementSync>();
  const statements = {
    prepare(sql: string): StatementSync {
      const existing = cache.get(sql);
      if (existing !== undefined) return existing;
      const statement = database.prepare(sql);
      cache.set(sql, statement);
      return statement;
    },
  };
  const snapshot = (sourceGeneration: number, selected?: readonly RunRecord[], waits?: ReadonlyMap<string, DelegationWaitState | null>,
    parentFacts?: ReadonlyMap<string, QueueParent | null>) => {
    const runs = selected ?? statements.prepare("SELECT * FROM runs ORDER BY id").all().map(runRecordFromRow);
    const parents = parentFacts ?? parentage(runs.map(run => run.envelope));
    const ids = JSON.stringify(runs.map(run => run.envelope.runId));
    const selectSources = (table: string, key: string, suffix: string) => selected === undefined
      ? statements.prepare(`SELECT * FROM ${table} ${suffix}`).all()
      : statements.prepare(`SELECT * FROM ${table} WHERE ${key} IN (SELECT value FROM json_each(?)) ${suffix}`).all(ids);
    const sources=(table:"run_results"|"run_receipts"|"run_failures")=>{
      const grouped=new Map<string,unknown>();
      const resolutions=new Map<string,unknown>();
      const selectedRows = table === "run_failures" ? selectSources(table,"run_id","ORDER BY run_id")
        : statements.prepare(`SELECT source.* FROM ${table} source JOIN runs run ON run.id=source.run_id
          JOIN run_results settlement ON settlement.run_id=run.id ${table === "run_receipts" ? "AND settlement.settlement_version=source.settlement_version" : "AND settlement.id=source.id"}
          WHERE ${CURRENT_RUN_SETTLEMENT_SQL} ${selected === undefined ? "" : "AND source.run_id IN (SELECT value FROM json_each(?))"} ORDER BY source.run_id`)
          .all(...(selected === undefined ? [] : [ids]));
      for(const raw of selectedRows) {
        const record=nativeOrdinaryRecordFromRow(table,raw);
        const row=z.object({run_id:z.string()}).parse(raw);
        if(grouped.has(row.run_id))throw new Error("summary-source-ambiguous");
        grouped.set(row.run_id,record);
        if(table === "run_failures")resolutions.set(row.run_id,failureResolutionFromRow(raw).resolution);
      }
      return {grouped,resolutions};
    };
    const results=sources("run_results").grouped,receipts=sources("run_receipts").grouped,failureSources=sources("run_failures");
    const failures=failureSources.grouped,resolutions=failureSources.resolutions;
    const events=new Map<string,{cursor:number;startedAt:string|null;queueTitle:string|null}>();
    const byRun=new Map(runs.map(run=>[String(run.envelope.runId),run]));
    const stateFilter = "kind IN ('admitted','claimed')";
    const stateRows = selected === undefined
      ? statements.prepare(`SELECT * FROM run_state_facts WHERE ${stateFilter} ORDER BY cursor`).all()
      : statements.prepare(`SELECT * FROM run_state_facts WHERE run_id IN (SELECT value FROM json_each(?)) AND ${stateFilter} ORDER BY run_id,cursor`).all(ids);
    for (const raw of stateRows) {
      const row = runStateFactFromRow(raw);
      const owner = byRun.get(row.runId);
      if (owner === undefined) throw new Error("run-summary-state-owner-missing");
      assertRunStateFactOwner(owner, row);
      const prior = events.get(row.runId) ?? { cursor: 0, startedAt: null, queueTitle: null };
      events.set(row.runId, { cursor: row.cursor, startedAt: prior.startedAt ?? (row.fact.kind === "claimed" ? row.fact.at : null),
        queueTitle: prior.queueTitle ?? (row.fact.kind === "admitted" ? row.fact.title : null) });
    }
    const children = new Map<string, { runId: string; state: string; outcome: string | null }[]>();
    const childRuns = selected === undefined ? runs : statements.prepare(`SELECT * FROM runs ${runIndex(database, "runs_parent_idx")} WHERE parent_id IN (SELECT value FROM json_each(?)) ORDER BY parent_id,id`).all(ids).map(runRecordFromRow);
    for (const run of childRuns) {
      const parent = run.envelope.parent?.runId;
      if (parent === undefined) continue;
      const group = children.get(parent) ?? [];
      group.push({ runId: run.envelope.runId, state: run.lifecycle.state, outcome: run.lifecycle.state === "terminal" ? run.lifecycle.outcome : null });
      children.set(parent, group);
    }
    const dependencies = new Map<string, string[]>();
    const dependencyRows = selected === undefined
      ? statements.prepare("SELECT * FROM delegation_dependencies ORDER BY id").all()
      : statements.prepare("SELECT * FROM delegation_dependencies WHERE parent_run_id IN (SELECT value FROM json_each(?)) ORDER BY parent_run_id,id").all(ids);
    for (const raw of dependencyRows) {
      const dependency=DependencyRecordSchema.parse(nativeOrdinaryRecordFromRow("delegation_dependencies",raw));
      const group = dependencies.get(dependency.parentRunId) ?? [];
      group.push(dependency.childRunId); dependencies.set(dependency.parentRunId, group);
    }
    const summaries = runs.map(run => {
      const id = run.envelope.runId, event = events.get(id);
      const parent = parents.get(id);
      if (parent === undefined) throw new Error("queue-parent-source-unavailable");
      return { ...deriveRunSummary(RunSummarySourceSchema.parse({ run,
        parent,
        delegationWait: waits?.has(id) === true ? waits.get(id) : waitState(run),
        cursor: event?.cursor ?? 0,
        startedAt: event?.startedAt ?? ("claimedAt" in run.lifecycle ? run.lifecycle.claimedAt : null),
        queueTitle: event?.queueTitle ?? null, children: children.get(id) ?? [], dependencyRunIds: dependencies.get(id) ?? [],
        result: results.get(id) ?? null, receipt: receipts.get(id) ?? null,
        failure: failures.get(id) ?? null, resolution: resolutions.get(id) ?? null,
      }), sourceGeneration), cancelRequested: run.cancelRequested === true };
    });
    return summaries.sort((a, b) => a.localDay.localeCompare(b.localDay) || a.runId.localeCompare(b.runId));
  };
  return {
    workflows() {
      return statements.prepare(`WITH RECURSIVE workflows(workflow) AS (SELECT min(workflow) FROM runs
        UNION ALL SELECT (SELECT min(workflow) FROM runs WHERE workflow>workflows.workflow) FROM workflows WHERE workflow IS NOT NULL)
        SELECT workflow FROM workflows WHERE workflow IS NOT NULL`).all().map(row => z.object({ workflow: z.string() }).parse(row).workflow);
    },
    read(sourceGeneration: number) {
      return snapshot(sourceGeneration).map(({ cancelRequested, ...summary }) => { void cancelRequested; return summary; });
    },
    query(sourceGeneration: number, input: RunSummaryQuery) {
      const query = RunSummaryQuerySchema.parse(input);
      const clauses = ["workflow=?"], values: (string | number)[] = [query.workflow];
      const add = (sql: string, ...parameters: (string | number)[]) => { clauses.push(sql); values.push(...parameters); };
      if (query.fromDay !== undefined) add("local_day>=?", query.fromDay);
      if (query.toDay !== undefined) add("local_day<=?", query.toDay);
      if (query.parentRunId !== undefined) {
        if (query.parentRunId === null) add("parent_id IS NULL");
        else add("parent_id=?", query.parentRunId);
      }
      if (query.sessionId !== undefined) add("session_id=?", query.sessionId);
      if (query.state !== undefined) add("state=?", query.state);
      if (query.status === "done" || query.status === "failed") add("state='terminal' AND outcome=?", query.status);
      else if (query.status === "cancelled") add("state='terminal' AND outcome IN ('cancelled','discarded','superseded')");
      else if (query.status === "blocked") add("state IN ('queued','parked-write')");
      else if (query.status === "interrupted") add("state='terminal' AND outcome='interrupted'");
      else if (query.status === "queued") add("state='queued'");
      else if (query.status === "awaiting-approval") add("state='parked-gate'");
      else if (query.status === "partial") add("0");
      else if (query.status !== undefined) add("state IN ('queued','claimed','validating','running')");
      const selected: RunRecord[] = [], waits = new Map<string, DelegationWaitState | null>();
      const parents = new Map<string, QueueParent | null>();
      let after = query.after;
      for (;;) {
        const cursorClause = after === undefined ? "" : " AND (local_day>? OR (local_day=? AND id>?))";
        const cursorValues = after === undefined ? [] : [after.localDay, after.localDay, after.runId];
        const candidates = statements.prepare(`SELECT * FROM runs ${runIndex(database, "runs_workflow_day_idx")} WHERE ${clauses.join(" AND ")}${cursorClause}
          ORDER BY local_day,id LIMIT ?`).all(...values, ...cursorValues, query.limit + 1).map(runRecordFromRow);
        if (query.topLevel === true) {
          const missing = candidates.filter(run => !parents.has(run.envelope.runId));
          for (const [runId, parent] of parentage(missing.map(run => run.envelope))) parents.set(runId, parent);
        }
        for (const run of candidates) {
          if (query.topLevel === true) {
            const parent = parents.get(run.envelope.runId);
            if (parent === undefined) throw new Error("queue-parent-source-unavailable");
            if (!isQueueTopLevel({ parent })) continue;
          }
          const delegationWait = waitState(run);
          if (query.status !== undefined && deriveRunStatus({ ...run, delegationWait }) !== query.status) continue;
          waits.set(run.envelope.runId, delegationWait);
          selected.push(run);
          if (selected.length > query.limit) break;
        }
        const last = candidates.at(-1);
        if (selected.length > query.limit || candidates.length <= query.limit || last === undefined) break;
        after = { localDay: searchPartitionDay(new Date(last.envelope.enqueuedAt)), runId: last.envelope.runId };
      }
      const rows = snapshot(sourceGeneration, selected, waits, query.topLevel === true ? parents : undefined);
      const items = rows.slice(0, query.limit), last = items.at(-1);
      return { items, next: rows.length > query.limit && last !== undefined ? { localDay: last.localDay, runId: last.runId } : null };
    },
    calendar(sourceGeneration: number, input: { month: string; day: string; today: string }) {
      const { month, day, today } = CalendarStoreQuerySchema.parse(input);
      if (day > today) throw new Error("calendar-future-day");
      const countRow = z.strictObject({ day: z.iso.date(), workflowId: z.null(), records: PositiveIntSchema });
      const monthStart = `${month}-01`, monthEnd = `${month}-31`;
      const reads: IndexedDayReads = { prepare: sql => statements.prepare(sql), runIndex: () => runIndex(database, "runs_day_idx") };
      const counts = new Map(readMonthCounts(reads, { month, today, kind: "roots" })
        .map(raw => { const row = countRow.parse(raw); return [row.day, row.records] as const; }));
      const roots = {
        first: seekDay(reads, { today, order: "ASC", rootsOnly: true }),
        last: seekDay(reads, { today, order: "DESC", rootsOnly: true }),
        previous: seekDay(reads, { today, order: "DESC", rootsOnly: true, relativeTo: day }),
        next: seekDay(reads, { today, order: "ASC", rootsOnly: true, relativeTo: day }),
      };
      const days = new Set(counts.keys());
      for (const boundary of Object.values(roots)) if (boundary !== null) days.add(boundary);
      const dateBindings: string[] = [];
      let childDays = "";
      if (roots.first !== null && roots.last !== null) {
        const relevant = ["local_day BETWEEN ? AND ?", "local_day<?", "local_day>?"];
        dateBindings.push(monthStart, monthEnd, roots.first, roots.last);
        if (roots.previous !== null) {
          relevant.push("(local_day>? AND local_day<?)");
          dateBindings.push(roots.previous, day);
        }
        if (roots.next !== null) {
          relevant.push("(local_day>? AND local_day<?)");
          dateBindings.push(day, roots.next);
        }
        childDays = `AND (${relevant.join(" OR ")})`;
      }
      const parentRow = z.object({ parentId: RunIdSchema, childRunId: RunIdSchema });
      const selectParents = statements.prepare(`SELECT parent_id AS parentId,min(id) AS childRunId FROM runs ${runIndex(database, "runs_parent_idx")}
        WHERE parent_id IS NOT NULL AND parent_id>? AND local_day<=? ${childDays}
        GROUP BY parent_id ORDER BY parent_id LIMIT ?`);
      const selectEnvelope = statements.prepare("SELECT envelope_json FROM runs WHERE id=?");
      const selectLinkedCounts = statements.prepare(`SELECT local_day AS day,count(*) AS count FROM json_each(?) linked
        CROSS JOIN runs ON runs.id=linked.value
        WHERE parent_id=? AND local_day<=? ${childDays} GROUP BY local_day ORDER BY local_day`);
      let afterParent = "";
      for (;;) {
        const parents = selectParents.all(afterParent, today, ...dateBindings, 500).map(raw => parentRow.parse(raw));
        for (const parent of parents) {
          const raw = z.object({ envelope_json: z.string() }).parse(selectEnvelope.get(parent.childRunId));
          const envelope = RunEnvelopeSchema.parse(JSON.parse(raw.envelope_json));
          if (envelope.runId !== parent.childRunId || envelope.parent?.runId !== parent.parentId) throw new Error("queue-parent-source-unavailable");
          const linked = [...parentage([envelope])].filter(([, fact]) => fact?.runId === parent.parentId && fact.visibility === "linked").map(([runId]) => runId);
          if (linked.length === 0) continue;
          const linkedCounts = selectLinkedCounts.all(JSON.stringify(linked), parent.parentId, today, ...dateBindings).map(raw => LinkedCount.parse(raw));
          for (const row of linkedCounts) {
            days.add(row.day);
            if (row.day >= monthStart && row.day <= monthEnd) counts.set(row.day, (counts.get(row.day) ?? 0) + row.count);
          }
        }
        const last = parents.at(-1);
        if (parents.length < 500 || last === undefined) break;
        afterParent = last.parentId;
      }
      const ordered = [...days].sort();
      const next = ordered.find(candidate => candidate > day) ?? null;
      return CalendarWireSchema.parse({ month, day, today, authorityGeneration: sourceGeneration,
        monthCounts: [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([day, count]) => ({ day, count })),
        firstDay: ordered.at(0) ?? null, lastDay: ordered.at(-1) ?? null,
        previousDay: ordered.findLast(candidate => candidate < day) ?? null,
        nextDay: day < today && (next === null || today < next) ? today : next });
    },
  };
}

type NavigationConnection = {
  authorityReadSnapshot<T>(read: () => T): T;
  validateSources(): void;
  prepare: DatabaseSync["prepare"];
  runIndex(index: "runs_day_idx"): string;
};
type BatchEdge = Readonly<{ owner: string; member: string; edge: string; group: string }>;

const LinkedCount = z.strictObject({ day: z.iso.date(), count: PositiveIntSchema });
const RunCount = z.strictObject({ workflowId: WorkflowIdSchema, day: z.iso.date(), records: PositiveIntSchema });
const Boundary = z.strictObject({ day: z.iso.date() });

const dailyRecordsParentGroupSql = `SELECT CASE WHEN e.value IS NOT NULL THEN json_extract(e.value,'$.group')
    WHEN p.workflow=r.workflow AND json_extract(r.envelope_json,'$.shape')='operation-member'
      AND json_extract(p.envelope_json,'$.shape')='operation' THEN p.workflow ELSE '' END
  FROM runs AS p LEFT JOIN json_each(?) AS e ON json_extract(e.value,'$.owner')=p.workflow
    AND json_extract(e.value,'$.member')=r.workflow AND json_extract(e.value,'$.edge')=json_extract(r.envelope_json,'$.parent.edgeId')
  WHERE p.id=r.parent_id AND p.trace_id=json_extract(r.envelope_json,'$.parent.tracePrefix')`;

export const dailyRecordsGroupSql = `CASE WHEN r.parent_id IS NULL THEN r.workflow ELSE coalesce((${dailyRecordsParentGroupSql}), '!') END`;

type IndexedDayReads = Pick<NavigationConnection, "prepare" | "runIndex">;
type MonthCountQuery = { month: string; today: string } & (
  { kind: "roots" } | { kind: "daily-records"; edges: readonly BatchEdge[] }
);

function readMonthCounts(connection: IndexedDayReads, query: MonthCountQuery) {
  const group = query.kind === "roots" ? "NULL" : dailyRecordsGroupSql;
  const roots = query.kind === "roots" ? "AND r.parent_id IS NULL" : "";
  const visible = query.kind === "roots" ? "" : "WHERE workflowId NOT IN ('', '!')";
  const dimensions = query.kind === "roots" ? "day" : "workflowId,day";
  const args = query.kind === "roots" ? [] : [JSON.stringify(query.edges)];
  return connection.prepare(`
    WITH sources AS (
      SELECT r.local_day AS day, ${group} AS workflowId
      FROM runs AS r ${connection.runIndex("runs_day_idx")}
      WHERE r.local_day BETWEEN ? AND ? AND r.local_day<=? ${roots}
    )
    SELECT workflowId,day,count(*) AS records FROM sources ${visible}
    GROUP BY ${dimensions} ORDER BY ${dimensions}
  `).all(...args, `${query.month}-01`, `${query.month}-31`, query.today);
}

function seekDay(connection: IndexedDayReads, { today, rootsOnly, order, relativeTo }:
  { today: string; rootsOnly: boolean; order: "ASC" | "DESC"; relativeTo?: string }) {
  const roots = rootsOnly ? "AND parent_id IS NULL" : "";
  const relative = relativeTo === undefined ? "" : order === "ASC" ? "AND local_day>?" : "AND local_day<?";
  const row = connection.prepare(`SELECT local_day AS day FROM runs ${connection.runIndex("runs_day_idx")}
    WHERE local_day<=? ${roots} ${relative} ORDER BY local_day ${order} LIMIT 1`)
    .get(today, ...(relativeTo === undefined ? [] : [relativeTo]));
  return row === undefined ? null : Boundary.parse(row).day;
}

export function readDailyRecordsNavigation(connection: NavigationConnection, { month, today, edges }:
  { month: string; today: string; edges: readonly BatchEdge[] }) {
  return connection.authorityReadSnapshot(() => {
    connection.validateSources();
    const counts = readMonthCounts(connection, { kind: "daily-records", month, today, edges }).map(row => RunCount.parse(row));
    const firstDay = seekDay(connection, { today, rootsOnly: false, order: "ASC" });
    const lastDay = seekDay(connection, { today, rootsOnly: false, order: "DESC" });
    return { counts, coverage: { firstDay, lastDay } };
  });
}
