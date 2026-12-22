import type { DsStatus } from "../../../ds/ui.js";
import { DAILY_RECORD_ACTION_LABELS, DAILY_RECORD_RESULT_LABELS, DailyRecordSchema, type DailyRecord, type DailyRecordsQuery, type DailyRecordsWire } from "../../../../models/dashboard/daily-records.js";
import { PACIFIC_TIME_ZONE } from "../../../../models/dashboard/search-calendar.js";
import { SYSTEM_NAME } from "../../../../models/dashboard/status-vocabulary.js";
import { recordIdentityLabel, recordJobLabel, type DailyRecordsViewModel } from "./daily-records-model.js";
import { formatCalendarDate, formatDay, formatDayTime } from "../../../lib/date-format.js";

type Dates = { from: string; to: string };
type Coverage = DailyRecordsWire["coverage"];

export const FIRST_RECORD_DATE = "2000-01-01";

export const RESULT_STATUS: Readonly<Record<DailyRecord["outcome"], DsStatus>> = Object.freeze({
  pending: "queued", completed: "verifiedDone", failed: "failed", cancelled: "cancelled", rejected: "cancelled", preview: "queued",
  "observed-existing": "verifiedDone", "verified-submission": "verifiedDone", "verified-recovery": "verifiedDone", unknown: "parked",
});

export const RESULTS = [{ value: "", label: "All results" }, ...DailyRecordSchema.shape.outcome.options.map(value => ({ value, label: DAILY_RECORD_RESULT_LABELS[value] }))];

export function isStale({ loading, failure, exportFailure }: DailyRecordsViewModel["snapshot"]): boolean {
  return loading || Boolean(failure) || exportFailure?.kind === "stale";
}

const shiftDay = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

export function datePresets(today: string): readonly (Dates & { label: string })[] {
  const yesterday = shiftDay(today, -1);
  const monthStart = `${today.slice(0, 7)}-01`;
  const lastMonthEnd = shiftDay(monthStart, -1);
  return [
    { label: "Yesterday", from: yesterday, to: yesterday },
    { label: "Last 7 days", from: shiftDay(today, -6), to: today },
    { label: "This month", from: monthStart, to: today },
    { label: "Last month", from: `${lastMonthEnd.slice(0, 7)}-01`, to: lastMonthEnd },
  ];
}

export function datesLabel(from: string, to: string, today: string): string {
  if (!from || !to) return "Choose dates";
  if (from === to) return from === today ? "Today" : dayLabel(from);
  const end = dayLabel(to);
  if (from.slice(0, 4) !== to.slice(0, 4)) return `${dayLabel(from)} – ${end}`;
  const start = dayLabel(from).split(",")[0];
  return from.slice(0, 7) === to.slice(0, 7) ? `${start} – ${Number(to.slice(8))}, ${to.slice(0, 4)}` : `${start} – ${end}`;
}

export function coverageLabel({ firstDay, lastDay }: Coverage): string {
  return firstDay && lastDay ? `Records cover ${formatCalendarDate(firstDay)}–${formatCalendarDate(lastDay)}` : "No retained records yet";
}

export function outsideCoverage({ firstDay, lastDay }: Coverage, { from, to }: Dates): boolean {
  return !firstDay || !lastDay || from < firstDay || to > lastDay;
}

export function identityExceptions({ unidentified, restricted, olderFormat, notVerified }: DailyRecordsWire["totals"]) {
  return [
    { label: "Unidentified", records: unidentified },
    { label: "Identity restricted", records: restricted },
    { label: "Not identified, older evidence", records: olderFormat },
    { label: "Identity not verified", records: notVerified },
  ].filter(({ records }) => records > 0);
}

const groupKey = (row: DailyRecord) => `${row.workflowId}:${!row.identityRestricted && row.person ? row.person.key : recordIdentityLabel(row)}`;

export function recordGroups(rows: readonly DailyRecord[]): DailyRecord[][] {
  const groups: DailyRecord[][] = [];
  for (const row of rows) {
    const last = groups.at(-1);
    if (last?.[0] && groupKey(last[0]) === groupKey(row)) last.push(row);
    else groups.push([row]);
  }
  return groups;
}

const dayLabel = (day: string) => formatDay(`${day}T00:00:00Z`, "UTC");

export function exportGroups(query: DailyRecordsQuery, value: DailyRecordsWire | undefined) {
  const { from, to, outcome } = value?.selection ?? query;
  const only = outcome ? ` · ${DAILY_RECORD_RESULT_LABELS[outcome]} only` : "";
  const count = value ? ` · ${value.totals.records} ${value.totals.records === 1 ? "record" : "records"}` : "";
  const dates = from === to ? { scope: "day" as const, label: dayLabel(from) } : { scope: "range" as const, label: `${dayLabel(from)} – ${dayLabel(to)}` };
  return [{ ...dates, label: `${dates.label}${count}` }, { scope: "workbook" as const, label: `Workbook · all dates${only}` }];
}

const ACTION_EXPECTED: ReadonlySet<DailyRecord["outcome"]> = new Set(["observed-existing", "verified-submission", "verified-recovery"]);

export function recordEvidence(row: DailyRecord): { key: string; value: string }[] {
  const time = (value: string) => formatDayTime(value, PACIFIC_TIME_ZONE);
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
