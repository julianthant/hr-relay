import type { DsStatus } from "../../../ds/ui.js";
import { DAILY_RECORD_ACTION_LABELS, DAILY_RECORD_RESULT_LABELS, DailyRecordSchema, DailyRecordsSelectionSchema, type DailyRecord, type DailyRecordsQuery, type DailyRecordsWire } from "../../../../models/dashboard/daily-records.js";
import { PACIFIC_TIME_ZONE } from "../../../../models/dashboard/search-calendar.js";
import { SYSTEM_NAME } from "../../../../models/dashboard/status-vocabulary.js";
import { recordIdentityLabel, recordJobLabel, type DailyRecordsViewModel } from "./daily-records-model.js";
import { formatDay, formatDayTime } from "../../../lib/date-format.js";
import { customDatesProblem, shiftDay, useDateRangeChoice, type DateRange, type FinishedDates } from "../../shared/date-range-choice-model.js";

const FIRST_RECORD_DATE = "2000-01-01";

export const RESULT_STATUS: Readonly<Record<DailyRecord["outcome"], DsStatus>> = Object.freeze({
  pending: "queued", completed: "verifiedDone", failed: "failed", cancelled: "cancelled", rejected: "cancelled", preview: "queued",
  "observed-existing": "verifiedDone", "verified-submission": "verifiedDone", "verified-recovery": "verifiedDone", unknown: "parked",
});

export const RESULTS = [{ value: "", label: "All results" }, ...DailyRecordSchema.shape.outcome.options.map(value => ({ value, label: DAILY_RECORD_RESULT_LABELS[value] }))];

export function isStale({ loading, failure, exportFailure }: DailyRecordsViewModel["snapshot"]): boolean {
  return loading || Boolean(failure) || exportFailure?.kind === "stale";
}

export function dateShortcuts({ from, to }: DateRange, today: string, firstDay: string) {
  const yesterday = shiftDay(today, -1);
  const monthStart = `${today.slice(0, 7)}-01`;
  const lastMonthEnd = shiftDay(monthStart, -1);
  const shortcuts = [
    { label: "Today", from: today, to: today },
    { label: "Yesterday", from: yesterday, to: yesterday },
    { label: "Last 7 days", from: shiftDay(today, -6), to: today },
    { label: "Last 30 days", from: shiftDay(today, -29), to: today },
    { label: "This month", from: monthStart, to: today },
    { label: "Last month", from: `${lastMonthEnd.slice(0, 7)}-01`, to: lastMonthEnd },
  ];
  const active = shortcuts.find(shortcut => shortcut.from === from && shortcut.to === to);
  return shortcuts.filter(shortcut => shortcut.to >= firstDay).map(shortcut => ({ ...shortcut, active: shortcut === active }));
}
const recordDatesProblem = (dates: DateRange, today: string) => customDatesProblem(dates, today)
  ?? DailyRecordsSelectionSchema.safeParse(dates).error?.issues[0]?.message;
function datesLine({ day, ...finished }: FinishedDates, { query, snapshot }: DailyRecordsViewModel): string | undefined {
  if (finished.from === query.from && finished.to === query.to) return undefined;
  const problem = recordDatesProblem(finished, day);
  const shown = snapshot.failure ? undefined : snapshot.value?.selection;
  if (problem && shown) return `${problem} Showing ${datesLabel(shown.from, shown.to)}.`;
  return snapshot.failure?.kind === "future" && problem?.endsWith("is after today.") ? undefined : problem;
}
export function useRecordDates(model: DailyRecordsViewModel) {
  const { query: { from, to }, today, metadata, change, showToday } = model;
  const select = (dates: DateRange) => change({ ...dates, month: dates.from.slice(0, 7) });
  const dates = useDateRangeChoice({ range: { from, to }, today, problemOf: recordDatesProblem, onRange: select,
    shortcuts: dateShortcuts({ from, to }, today, metadata?.coverage.firstDay ?? FIRST_RECORD_DATE),
    onShortcut: ({ label, ...range }) => label === "Today" ? showToday() : select({ from: range.from, to: range.to }) });
  return { ...dates, problem: dates.draft ? datesLine(dates.finished, model) : undefined };
}
function datesLabel(from: string, to: string): string {
  if (from === to) return dayLabel(from);
  const end = dayLabel(to);
  if (from.slice(0, 4) !== to.slice(0, 4)) return `${dayLabel(from)} – ${end}`;
  const start = dayLabel(from).split(",")[0];
  return from.slice(0, 7) === to.slice(0, 7) ? `${start} – ${Number(to.slice(8))}, ${to.slice(0, 4)}` : `${start} – ${end}`;
}

export const NOTHING_KEPT = "No records yet";

export function emptyRecordsTitle({ coverage, selection }: Pick<DailyRecordsWire, "coverage" | "selection">, today: string): string {
  if (coverage.firstDay === null) return NOTHING_KEPT;
  if (selection.workflow || selection.outcome) return "No records match these filters";
  return selection.from === today && selection.to === today ? "No records today" : "No records in this period";
}

export function identityExceptions({ unidentified, restricted, olderFormat, notVerified }: DailyRecordsWire["totals"]) {
  return [
    { label: "Unidentified", records: unidentified },
    { label: "Identity restricted", records: restricted },
    { label: "Not identified, older evidence", records: olderFormat },
    { label: "Identity not verified", records: notVerified },
  ].filter(({ records }) => records > 0);
}

const personKey = (row: DailyRecord) => identityKind(row) === "identified" ? `${row.workflowId}:${row.person?.key}` : row.id;

export function recordGroups(rows: readonly DailyRecord[]): DailyRecord[][] {
  const groups: DailyRecord[][] = [];
  for (const row of rows) {
    const last = groups.at(-1);
    if (last?.[0] && personKey(last[0]) === personKey(row)) last.push(row);
    else groups.push([row]);
  }
  return groups;
}

function identityKind(row: DailyRecord): "identified" | "unidentified" | "restricted" | "olderFormat" | "notVerified" {
  if (row.identityRestricted) return "restricted";
  if (row.unavailableReason === "older-evidence-format") return "olderFormat";
  if (row.unavailableReason === "identity-not-verified") return "notVerified";
  return row.person ? "identified" : "unidentified";
}

export function evidenceNames(rows: readonly DailyRecord[]): ReadonlyMap<string, string> {
  const seen = new Map<string, number>();
  return new Map(rows.map(row => {
    const { identity, job } = recordTitle(row);
    const name = [identity, ...(job === "—" ? [] : [job]), ...(row.attempt > 1 ? [`attempt ${row.attempt}`] : [])].join(", ");
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return [row.id, count === 1 ? name : `${name}, record ${count}`];
  }));
}

const dayLabel = (day: string) => formatDay(`${day}T00:00:00Z`, "UTC");

export function exportGroups(query: DailyRecordsQuery, value: DailyRecordsWire | undefined) {
  const { from, to, outcome } = value?.selection ?? query;
  const only = outcome ? ` · ${DAILY_RECORD_RESULT_LABELS[outcome]} only` : "";
  const count = value ? ` · ${value.totals.records} ${value.totals.records === 1 ? "record" : "records"}` : "";
  const dates = from === to ? { scope: "day" as const, label: dayLabel(from) } : { scope: "range" as const, label: `${dayLabel(from)} – ${dayLabel(to)}` };
  return [{ ...dates, label: `${dates.label}${count}${only}` }, { scope: "workbook" as const, label: `Workbook · all dates${only}` }];
}

const ACTION_EXPECTED: ReadonlySet<DailyRecord["outcome"]> = new Set(["observed-existing", "verified-submission", "verified-recovery"]);

export function recordEvidence(row: DailyRecord): { key: string; value: string }[] {
  const time = (value: string) => `${formatDayTime(value, PACIFIC_TIME_ZONE)} Pacific`;
  const { action, finishedAt } = row;
  const act = action ? `${SYSTEM_NAME[action.system]} · ${DAILY_RECORD_ACTION_LABELS[action.completion]} · ${action.at ? time(action.at) : "Time unavailable"}` : undefined;
  return [
    { key: "Queued", value: time(row.queuedAt) },
    { key: "Finished", value: finishedAt ? time(finishedAt) : row.outcome === "pending" ? undefined : "Unavailable" },
    { key: "Document", value: row.identityRestricted ? "Identity restricted" : row.document ?? undefined },
    { key: "Action", value: act ?? (ACTION_EXPECTED.has(row.outcome) ? "Unavailable" : undefined) },
  ].flatMap(({ key, value }) => value === undefined ? [] : [{ key, value }]);
}

export function recordTitle(row: DailyRecord) {
  const named = !row.identityRestricted && Boolean(row.person?.label);
  return {
    identity: recordIdentityLabel(row),
    tone: named ? "text-ui-primary" : "text-ui-muted",
    job: row.job && !row.identityRestricted ? recordJobLabel(row) : "—",
  };
}
