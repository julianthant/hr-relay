import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { searchPartitionDay } from "../../../models/dashboard/search-calendar.js";
import { ErrorCatalogCodeSchema } from "../../../models/failures/error-catalog.js";
import { ErrorCodeSchema, IsoInstantSchema, LocalDateSchema, NodeIdSchema, RunIdSchema, WorkflowIdSchema } from "../../../rules/identity/ids.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { dashboardReadSlice } from "../../storage/sqlite/dashboard-read-slice.js";

const PAGE_SIZE = 48;
export const FAILURE_PATTERN_GROUP_LIMIT = 10;
export const FAILURE_PATTERN_EXAMPLE_LIMIT = 3;
export const failurePatternInput = z.strictObject({ workflow: WorkflowIdSchema.nullable(), range: z.literal(["today", 7, 30]) });
export type FailurePatternInput = z.input<typeof failurePatternInput>;

const example = z.strictObject({ runId: RunIdSchema, day: LocalDateSchema, number: z.number().int().positive().nullable(), version: z.number().int().positive() });
const group = z.strictObject({ workflow: WorkflowIdSchema, workflowLabel: z.string().min(1), step: z.string().min(1),
  code: ErrorCatalogCodeSchema, dryRun: z.boolean(), count: z.number().int().positive(), runs: z.array(example).min(1).max(FAILURE_PATTERN_EXAMPLE_LIMIT) });
export const failurePatternResult = z.strictObject({ groups: z.array(group).max(FAILURE_PATTERN_GROUP_LIMIT),
  live: z.number().int().nonnegative(), dry: z.number().int().nonnegative(), more: z.boolean() });
type Group = z.infer<typeof group>;
const rowSchema = example.extend({ workflow: WorkflowIdSchema, dry: z.literal([0, 1]), node: NodeIdSchema.nullable(),
  code: ErrorCodeSchema, failedAt: IsoInstantSchema });
type Row = z.infer<typeof rowSchema>;
type Cursor = Readonly<Pick<Row, "day" | "runId">>;

export function readFailurePatternPage(database: DatabaseSync, hasArchive: boolean, through: string, after?: Cursor): Row[] {
  const from = (store: "main" | "history") => database.prepare(`
    WITH page AS MATERIALIZED (
      SELECT run_id, local_day, workflow, dry_run, source_version, failure_code FROM ${store}.run_search
      WHERE state='failed' AND local_day<=? ${after === undefined ? "" : "AND (local_day,run_id)>(?,?)"}
      ORDER BY local_day,run_id LIMIT ${PAGE_SIZE}
    )
    SELECT s.run_id AS runId,s.local_day AS day,r.run_number AS number,s.source_version AS version,s.workflow,s.dry_run AS dry,
      json_extract(f.payload_json,'$.nodeId') AS node,f.code,f.created_at AS failedAt
    FROM page s LEFT JOIN ${store}.runs r ON r.id=s.run_id AND r.outcome='failed' AND r.workflow=s.workflow
      AND r.local_day=s.local_day AND r.dry_run=s.dry_run AND r.version=s.source_version
    LEFT JOIN ${store}.run_failures f ON f.id=json_extract(r.lifecycle_json,'$.failureId') AND f.run_id=r.id AND f.code=s.failure_code
    ORDER BY s.local_day,s.run_id`).all(through, ...(after === undefined ? [] : [after.day, after.runId])).map(row => rowSchema.parse(row));
  const rows = from("main");
  if (hasArchive) {
    rows.push(...from("history"));
    rows.sort((a, b) => a.day.localeCompare(b.day) || a.runId.localeCompare(b.runId));
  }
  return rows.slice(0, PAGE_SIZE);
}

type PatternPageReader = { readFailurePatternPage(through: string, after?: Cursor): Row[] };

export function* queryFailurePatterns(database: PatternPageReader, input: FailurePatternInput, nowMs: number,
  resolve: (workflow: string) => AnyWorkflowDescriptor | undefined): Generator<void, z.infer<typeof failurePatternResult>, void> {
  const through = searchPartitionDay(new Date(nowMs)), lower = new Date(`${through}T00:00:00Z`);
  const days = input.range === "today" ? 1 : input.range;
  lower.setUTCDate(lower.getUTCDate() - days + 1);
  const since = lower.toISOString().slice(0, 10);
  const groups = new Map<string, { group: Group; examples: { run: Group["runs"][number]; at: number }[] }>();
  let live = 0, dry = 0, after: Cursor | undefined;
  for (;;) {
    const rows = database.readFailurePatternPage(through, after);
    for (const row of rows) {
      if (input.workflow !== null && row.workflow !== input.workflow) continue;
      const at = Date.parse(row.failedAt);
      if (at > nowMs || searchPartitionDay(new Date(at)) < since) continue;
      const { runId, day, number, version, workflow, dry: mode, node } = row, dryRun = mode === 1;
      if (dryRun) dry++;
      else live++;
      const descriptor = resolve(workflow);
      const category = node === null ? undefined : descriptor?.timeline.find(step => step.nodes.some(candidate => candidate.id === node));
      const registered = ErrorCatalogCodeSchema.safeParse(row.code);
      const code = registered.success ? registered.data : "ERROR_CATALOG_CODE_UNREGISTERED";
      const key = JSON.stringify([workflow, category?.key ?? null, code, mode]);
      let entry = groups.get(key);
      if (entry === undefined) {
        entry = { group: { workflow, workflowLabel: descriptor?.label ?? workflow, step: category?.label ?? "Step unavailable",
          code, dryRun, count: 0, runs: [] }, examples: [] };
        groups.set(key, entry);
      }
      entry.group.count++;
      entry.examples.push({ run: { runId, day, number, version }, at });
      entry.examples.sort((a, b) => b.at - a.at || a.run.runId.localeCompare(b.run.runId));
      if (entry.examples.length > FAILURE_PATTERN_EXAMPLE_LIMIT) entry.examples.pop();
    }
    after = rows.at(-1);
    if (after === undefined || rows.length < PAGE_SIZE) break;
    yield;
  }
  const check = dashboardReadSlice(), top: [string, Group][] = [];
  for (const [key, { group, examples }] of groups) {
    top.push([key, { ...group, runs: examples.map(({ run }) => run) }]);
    top.sort(([aKey, a], [bKey, b]) => b.count - a.count || aKey.localeCompare(bKey));
    if (top.length > FAILURE_PATTERN_GROUP_LIMIT) top.pop();
    yield* check();
  }
  return failurePatternResult.parse({ groups: top.map(([, group]) => group), live, dry, more: groups.size > top.length });
}
