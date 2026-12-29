import { DAILY_RECORD_RESULT_LABELS, DailyRecordSchema, type DailyRecord, type DailyRecordsQuery, type DailyRecordsWire } from "../../../../models/dashboard/daily-records.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../../models/dashboard/queue-fields.js";

type FilterPatch = Pick<DailyRecordsQuery, "workflow" | "workflowIds" | "outcome" | "outcomes" | "sort">;
type WorkflowId = NonNullable<DailyRecordsQuery["workflow"]>;
type Named = Readonly<{ id: string; label: string }>;
export type FilterOption<T extends string> = Readonly<{ value: T; label: string }>;
export type RecordSort = DailyRecordsQuery["sort"];
export type SortColumn = "person" | "workflow" | "result" | "time";
export type Sorting = Readonly<{ sort: RecordSort; choose: (column: SortColumn) => void }>;
type SortDirection = "ascending" | "descending" | "none";

export const SORT_LABELS: Readonly<Record<SortColumn, string>> = Object.freeze({ person: "Person", workflow: "Workflow", result: "Result", time: "Time" });

const RESULTS_NAMED = 2;

export const RESULTS: readonly FilterOption<DailyRecord["outcome"]>[] = Object.freeze(DailyRecordSchema.shape.outcome.options
  .map(value => Object.freeze({ value, label: DAILY_RECORD_RESULT_LABELS[value] })));

export const chosen = <T extends string>(single: T | undefined, several: readonly T[] | undefined): readonly T[] =>
  several ?? (single === undefined ? [] : [single]);

const grouped = <T extends string>(values: readonly T[]) => values.length > 1
  ? { single: undefined, several: [...values].sort() }
  : { single: values[0], several: undefined };

export function workflowPatch(values: readonly WorkflowId[], sort: RecordSort): FilterPatch {
  const { single, several } = grouped(values);
  const patch = { workflow: single, workflowIds: several };
  return single !== undefined && sort?.startsWith("workflow-") ? { ...patch, sort: undefined } : patch;
}

export function resultPatch(values: readonly DailyRecord["outcome"][]): FilterPatch {
  const { single, several } = grouped(values);
  return { outcome: single, outcomes: several };
}

export function workflowOptions(query: DailyRecordsQuery, metadata: DailyRecordsWire | undefined, known: readonly Named[] | undefined): readonly FilterOption<WorkflowId>[] {
  const served = metadata?.workflows.map(({ workflowId, label }) => ({ value: workflowId, label })) ?? [];
  const missing = chosen(query.workflow, query.workflowIds).filter(id => !served.some(({ value }) => value === id));
  const name = (id: string) => metadata ? UNAVAILABLE_WORKFLOW_LABEL : known?.find(workflow => workflow.id === id)?.label ?? "Selected workflow";
  return [...served, ...missing.map(value => ({ value, label: name(value) }))];
}

export function filterSummary<T extends string>(options: readonly FilterOption<T>[], values: readonly T[], plural: string): string | undefined {
  const [first] = values;
  return values.length > 1 ? `${values.length} ${plural}` : options.find(({ value }) => value === first)?.label;
}

export function resultsOnly(outcomes: readonly DailyRecord["outcome"][]): string {
  if (outcomes.length === 0) return "";
  const names = outcomes.length > RESULTS_NAMED ? `${outcomes.length} results` : outcomes.map(outcome => DAILY_RECORD_RESULT_LABELS[outcome]).join(" and ");
  return ` · ${names} only`;
}

export function sortDirection(column: SortColumn, sort: RecordSort): SortDirection {
  const [active, way] = (sort ?? "time-desc").split("-");
  if (active !== column) return "none";
  return way === "asc" ? "ascending" : "descending";
}

export const sortFalls = (column: SortColumn, direction: SortDirection) => direction === "none" ? column === "time" : direction === "descending";

export function sortPatch(column: SortColumn, sort: RecordSort): FilterPatch {
  const direction = sortDirection(column, sort);
  if (sortFalls(column, direction) !== (direction === "none")) return { sort: `${column}-asc` };
  return { sort: column === "time" ? undefined : `${column}-desc` };
}
