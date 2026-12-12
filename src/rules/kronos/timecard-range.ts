import { resolveTimecardDate, type TimecardDateRange } from "../time/timecard-period.js";
import type { TimecardGridRow } from "./separation-timecard.js";

const DAY_MS = 24 * 60 * 60 * 1000;

function calendarDaysBetween(from: Date, to: Date): number {
  return Math.round((startOfDay(to) - startOfDay(from)) / DAY_MS);
}

export function startOfDay(at: Date): number {
  return new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
}

function describeDay(at: Date): string {
  return `${String(at.getMonth() + 1).padStart(2, "0")}/${String(at.getDate()).padStart(2, "0")}/${String(at.getFullYear())}`;
}

export function enumerateRangeDays(range: TimecardDateRange): readonly string[] {
  const days: string[] = [];
  const cursor = new Date(range.start.getFullYear(), range.start.getMonth(), range.start.getDate());
  const end = startOfDay(range.end);
  if (startOfDay(cursor) > end) {
    throw new Error(`[new-kronos] inverted timecard range ${describeDay(range.start)} - ${describeDay(range.end)}`);
  }
  for (let guard = 0; guard <= 400; guard++) {
    days.push(describeDay(cursor));
    if (startOfDay(cursor) >= end) return days;
    cursor.setDate(cursor.getDate() + 1);
  }
  throw new Error(
    `[new-kronos] timecard range ${describeDay(range.start)} - ${describeDay(range.end)} spans more than 400 days`,
  );
}

interface TimecardRangeCoverage {
  readonly expected: readonly string[];
  readonly observed: ReadonlySet<string>;
  readonly missing: readonly string[];
  readonly outside: readonly string[];
  readonly complete: boolean;
}

export function timecardRangeCoverage(
  rows: readonly Readonly<{ month: number; day: number }>[],
  range: TimecardDateRange,
): TimecardRangeCoverage {
  const resolution = periodAlignedResolutionRange(range);
  const observed = new Set<string>();
  const outside: string[] = [];
  for (const row of rows) {
    const resolved = resolveTimecardDate(row.month, row.day, resolution);
    if (resolved === null) outside.push(`${String(row.month)}/${String(row.day)}`);
    else observed.add(resolved);
  }
  const expected = enumerateRangeDays(range);
  const missing = expected.filter((day) => !observed.has(day));
  return Object.freeze({
    expected,
    observed,
    missing: Object.freeze(missing),
    outside: Object.freeze([...new Set(outside)]),
    complete: missing.length === 0 && outside.length === 0,
  });
}

export function describeTimecardCoverage(
  coverage: TimecardRangeCoverage,
  range: TimecardDateRange,
): string {
  const shown = coverage.missing.slice(0, 8).join(", ");
  return `covers ${String(coverage.observed.size)} of ${String(coverage.expected.length)} days in `
    + `${describeDay(range.start)} - ${describeDay(range.end)} — missing ${shown}`
    + (coverage.missing.length > 8 ? ` and ${String(coverage.missing.length - 8)} more` : "");
}

export function assertTimecardCoversRange(
  rows: readonly TimecardGridRow[],
  range: TimecardDateRange,
): void {
  if (rows.length === 0) {
    throw new Error(
      `[new-kronos] timecard grid produced ZERO rows for ${describeDay(range.start)} - ${describeDay(range.end)}`
      + " — the grid was not read; this is not an empty timecard",
    );
  }
  const coverage = timecardRangeCoverage(rows, range);
  if (coverage.complete) return;
  if (coverage.outside.length > 0) {
    throw new Error(
      `[new-kronos] timecard grid rows ${coverage.outside.join(", ")} belong to no year inside `
      + `${describeDay(range.start)} - ${describeDay(range.end)} — the grid rendered a DIFFERENT period `
      + "than the one that was applied; refusing to derive a last punch from rows that are not this window's",
    );
  }
  throw new Error(
    `[new-kronos] timecard grid read ${describeTimecardCoverage(coverage, range)}`
    + " — the virtualized grid was not scrolled to the end; refusing to derive a last punch from a partial read",
  );
}

const PERIOD_ALIGNMENT_SLACK_DAYS = 31;
export function periodAlignedResolutionRange(range: TimecardDateRange): TimecardDateRange {
  const widened = {
    start: new Date(
      range.start.getFullYear(), range.start.getMonth(),
      range.start.getDate() - PERIOD_ALIGNMENT_SLACK_DAYS,
    ),
    end: new Date(
      range.end.getFullYear(), range.end.getMonth(),
      range.end.getDate() + PERIOD_ALIGNMENT_SLACK_DAYS,
    ),
  };
  const spanDays = calendarDaysBetween(widened.start, widened.end);
  if (spanDays > 330) {
    throw new Error(
      `[new-kronos] timecard window ${describeDay(range.start)} - ${describeDay(range.end)} is too wide to `
      + `resolve grid years unambiguously once widened for pay-period alignment (${String(spanDays)} days)`,
    );
  }
  return widened;
}

export function parseAppliedRangeLabel(label: string): TimecardDateRange | null {
  const match = /^\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\s*[-–]\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\s*$/u.exec(label);
  if (match === null) return null;
  const [, sm = "", sd = "", sy = "", em = "", ed = "", ey = ""] = match;
  const start = new Date(Number(sy), Number(sm) - 1, Number(sd));
  const end = new Date(Number(ey), Number(em) - 1, Number(ed));
  if (start.getMonth() !== Number(sm) - 1 || start.getDate() !== Number(sd)) return null;
  if (end.getMonth() !== Number(em) - 1 || end.getDate() !== Number(ed)) return null;
  return { start, end };
}

export function rangesAreSameDays(left: TimecardDateRange, right: TimecardDateRange): boolean {
  return startOfDay(left.start) === startOfDay(right.start)
    && startOfDay(left.end) === startOfDay(right.end);
}

export function formatRangeBound(at: Date): string {
  return describeDay(at);
}

export function parseTimecardDate(value: string, label: string): Date {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(value.trim());
  if (match === null) throw new Error(`[new-kronos] ${label} ${JSON.stringify(value)} is not M/D/YYYY`);
  const [, m = "", d = "", y = ""] = match;
  const parsed = new Date(Number(y), Number(m) - 1, Number(d));
  if (parsed.getFullYear() !== Number(y) || parsed.getMonth() !== Number(m) - 1
    || parsed.getDate() !== Number(d)) {
    throw new Error(`[new-kronos] ${label} ${JSON.stringify(value)} is not a real calendar date`);
  }
  return parsed;
}
