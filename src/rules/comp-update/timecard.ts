import type { TimecardGridRow } from "../kronos/separation-timecard.js";
import { assertTimecardCoversRange, parseTimecardDate, formatRangeBound, periodAlignedResolutionRange } from "../kronos/timecard-range.js";
import { formatTimecardDate, type TimecardDateRange } from "../time/timecard-period.js";
import { addSeparationDays, requireEpoch } from "../time/separation-calendar.js";

export function compensationTimecardWindows(start: string, end: string) {
  if (requireEpoch(start, "compensation start") > requireEpoch(end, "compensation end")) throw new Error("Compensation timecard range is inverted");
  const windows: { start: string; end: string }[] = [];
  let cursor = start;
  for (let index = 0; index < 1200; index++) {
    const next = addSeparationDays(cursor, 27);
    const bound = requireEpoch(next, "window") < requireEpoch(end, "end") ? next : end;
    windows.push({ start: cursor, end: bound });
    if (bound === end) return windows.reverse();
    cursor = addSeparationDays(bound, 1);
  }
  throw new Error("Compensation timecard range exceeds the supported history ceiling");
}

function dailyHours(raw: string): number {
  if (raw === "") return 0;
  const clock = /^(-?)(\d+):([0-5]\d)$/u.exec(raw);
  if (clock === null && !/^-?\d+(?:\.\d+)?$/u.test(raw)) throw new Error("Compensation timecard Daily hours are unreadable");
  const hours = clock === null ? Number(raw) : (clock[1] === "-" ? -1 : 1) * (Number(clock[2]) + Number(clock[3]) / 60);
  if (!Number.isFinite(hours)) throw new Error("Compensation timecard Daily hours are unreadable");
  return hours;
}

export function foldCompensationTimecard(rows: readonly TimecardGridRow[], range: TimecardDateRange) {
  assertTimecardCoversRange(rows, range);
  const dates = new Map<string, { punch: boolean; clockIn: boolean; positive: boolean }>();
  for (const row of rows) {
    const date = formatTimecardDate(row.month, row.day, periodAlignedResolutionRange(range));
    const at = parseTimecardDate(date, "compensation timecard day");
    if (at < range.start || at > range.end) continue;
    const current = dates.get(date) ?? { punch: false, clockIn: false, positive: false };
    const clockIn = /\d+:\d+\s*(?:AM|PM)/iu.test(row.punchIn);
    current.punch ||= clockIn || /\d+:\d+\s*(?:AM|PM)/iu.test(row.punchOut);
    current.clockIn ||= clockIn;
    current.positive ||= dailyHours(row.daily) > 0;
    dates.set(date, current);
  }
  const ordered = [...dates].sort(([a], [b]) => requireEpoch(b, "timecard date") - requireEpoch(a, "timecard date"));
  return { lastDateWorked: ordered.find(([, row]) => row.punch && row.positive)?.[0] ?? null,
    lastClockInDate: ordered.find(([, row]) => row.clockIn)?.[0] ?? null };
}

export function hasCurrentPacificMonthClockIn(date: string | null, through: string): boolean {
  if (date === null) return false;
  const actual = parseTimecardDate(date, "clock-in date"), end = parseTimecardDate(through, "through date");
  return actual <= end && formatRangeBound(actual).slice(0, 2) === through.slice(0, 2) && actual.getFullYear() === end.getFullYear();
}
