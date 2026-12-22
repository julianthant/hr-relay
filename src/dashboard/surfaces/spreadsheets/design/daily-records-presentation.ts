import type { DsStatus } from "../../../ds/ui.js";
import { DAILY_RECORD_ACTION_LABELS, DAILY_RECORD_RESULT_LABELS, type DailyRecord, type DailyRecordsQuery, type DailyRecordsWire } from "../../../../models/dashboard/daily-records.js";
import { PACIFIC_TIME_ZONE } from "../../../../models/dashboard/search-calendar.js";
import { SYSTEM_NAME } from "../../../../models/dashboard/status-vocabulary.js";
import { formatCalendarDate, formatDay, formatDayTime } from "../../../lib/date-format.js";

type Dates = { from: string; to: string };
type Coverage = DailyRecordsWire["coverage"];

export const FIRST_RECORD_DATE = "2000-01-01";

export const RESULT_STATUS: Readonly<Record<DailyRecord["outcome"], DsStatus>> = Object.freeze({
  pending: "queued", completed: "verifiedDone", failed: "failed", cancelled: "cancelled", rejected: "cancelled", preview: "queued",
  "observed-existing": "verifiedDone", "verified-submission": "verifiedDone", "verified-recovery": "verifiedDone", unknown: "parked",
});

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

export function coverageLabel({ firstDay, lastDay }: Coverage): string {
  return firstDay && lastDay ? `Records cover ${formatCalendarDate(firstDay)}–${formatCalendarDate(lastDay)}` : "No records yet";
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

export function samePerson(row: DailyRecord, previous: DailyRecord | undefined): boolean {
  return previous !== undefined && !row.identityRestricted && !previous.identityRestricted && row.person !== null
    && row.person.key === previous.person?.key && row.workflowId === previous.workflowId;
}

const dayLabel = (day: string) => formatDay(`${day}T00:00:00Z`, "UTC");

export function exportGroups(query: DailyRecordsQuery, value: DailyRecordsWire | undefined) {
  const { from, to, outcome } = value?.selection ?? query;
  const only = outcome ? ` · ${DAILY_RECORD_RESULT_LABELS[outcome]} only` : "";
  const count = value ? ` · ${value.totals.records} ${value.totals.records === 1 ? "record" : "records"}` : "";
  const dates = from === to ? { scope: "day" as const, label: dayLabel(from) } : { scope: "range" as const, label: `${dayLabel(from)} – ${dayLabel(to)}` };
  return [{ ...dates, label: `${dates.label}${count}` }, { scope: "workbook" as const, label: `Workbook · all dates${only}` }];
}

export function recordEvidence(row: DailyRecord): { key: string; value: string }[] {
  const time = (value: string | null) => value ? formatDayTime(value, PACIFIC_TIME_ZONE) : "Unavailable";
  const { action } = row;
  return [
    { key: "Run", value: row.runId },
    ...(row.parentRunId ? [{ key: "Parent run", value: row.parentRunId }] : []),
    ...(row.retryOfRunId ? [{ key: "Retry of run", value: row.retryOfRunId }] : []),
    { key: "Item", value: row.itemId },
    { key: "Attempt", value: String(row.attempt) },
    { key: "Document", value: row.identityRestricted ? "Unavailable" : row.document ?? "Unavailable" },
    { key: "Queued", value: time(row.queuedAt) },
    { key: "Finished", value: time(row.finishedAt) },
    { key: "Action", value: action ? `${SYSTEM_NAME[action.system]} · ${DAILY_RECORD_ACTION_LABELS[action.completion]} · ${time(action.at)}` : "Unavailable" },
  ];
}
