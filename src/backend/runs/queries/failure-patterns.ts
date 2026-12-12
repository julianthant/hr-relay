import { z } from "zod";
import { searchPartitionDay } from "../../../models/dashboard/search-calendar.js";
import { ErrorCatalogCodeSchema } from "../../../models/failures/error-catalog.js";
import { LocalDateSchema, RunIdSchema, WorkflowIdSchema } from "../../../rules/identity/ids.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { dashboardReadSlice } from "../../storage/sqlite/dashboard-read-slice.js";
import { storedWorkflowView } from "./stored-run-read.js";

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
type PatternPageReader = Pick<AuthorityDatabase["dashboard"], "readFailurePatternPage">;

type FailureRow = ReturnType<PatternPageReader["readFailurePatternPage"]>["rows"][number];
type Groups = Map<string, { group: Group; examples: { run: Group["runs"][number]; at: number }[] }>;

function recordFailure(groups: Groups, row: FailureRow, view: ReturnType<typeof storedWorkflowView<AnyWorkflowDescriptor>>, at: number) {
  const { runId, day, number, version, dry: mode, node } = row, dryRun = mode === 1;
  const category = view.state !== "registered" || node === null ? undefined : view.descriptor.timeline.find(step => step.nodes.some(candidate => candidate.id === node));
  const registered = ErrorCatalogCodeSchema.safeParse(row.code);
  const code = registered.success ? registered.data : "ERROR_CATALOG_CODE_UNREGISTERED";
  const key = JSON.stringify([view.workflowId, category?.key ?? null, code, mode]);
  let entry = groups.get(key);
  if (entry === undefined) {
    entry = { group: { workflow: WorkflowIdSchema.parse(view.workflowId), workflowLabel: view.state === "registered" ? view.descriptor.label : view.label, step: category?.label ?? "Step unavailable",
      code, dryRun, count: 0, runs: [] }, examples: [] };
    groups.set(key, entry);
  }
  entry.group.count++;
  entry.examples.push({ run: { runId, day, number, version }, at });
  entry.examples.sort((a, b) => b.at - a.at || a.run.runId.localeCompare(b.run.runId));
  if (entry.examples.length > FAILURE_PATTERN_EXAMPLE_LIMIT) entry.examples.pop();
  return dryRun;
}

export function* queryFailurePatterns(database: PatternPageReader, input: FailurePatternInput, nowMs: number,
  resolve: (workflow: string) => AnyWorkflowDescriptor | undefined): Generator<void, z.infer<typeof failurePatternResult>, void> {
  const through = searchPartitionDay(new Date(nowMs)), lower = new Date(`${through}T00:00:00Z`);
  const days = input.range === "today" ? 1 : input.range;
  lower.setUTCDate(lower.getUTCDate() - days + 1);
  const since = lower.toISOString().slice(0, 10);
  const groups: Groups = new Map();
  let live = 0, dry = 0, after: Parameters<PatternPageReader["readFailurePatternPage"]>[1];
  for (;;) {
    const { rows, next } = database.readFailurePatternPage(through, after);
    for (const row of rows) {
      const at = Date.parse(row.failedAt);
      if (at > nowMs || searchPartitionDay(new Date(at)) < since) continue;
      const view = storedWorkflowView(resolve, row.workflow);
      if (input.workflow !== null && view.workflowId !== input.workflow) continue;
      if (recordFailure(groups, row, view, at)) dry++;
      else live++;
    }
    if (next === undefined) break;
    after = next;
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
