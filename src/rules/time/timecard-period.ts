import { z } from "zod";
import type { Clock } from "./clock.js";

export const TimecardDateRangeSchema = z.strictObject({
  start: z.date(),
  end: z.date(),
});

export const TimecardMonthDaySchema = z.strictObject({
  month: z.number().int().min(1).max(12),
  day: z.number().int().min(1).max(31),
});

export const VisibleTimecardMonthDaysSchema = z.strictObject({
  first: TimecardMonthDaySchema,
  last: TimecardMonthDaySchema,
});

export type TimecardDateRange = z.infer<typeof TimecardDateRangeSchema>;
export type TimecardMonthDay = z.infer<typeof TimecardMonthDaySchema>;
export type VisibleTimecardMonthDays = z.infer<typeof VisibleTimecardMonthDaysSchema>;

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PERIOD_SPAN_DAYS = 62;

function startOfDay(at: Date): number {
  return new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
}

function calendarDaysBetween(from: Date, to: Date): number {
  return Math.round((startOfDay(to) - startOfDay(from)) / DAY_MS);
}

function describeDate(at: Date): string {
  return `${String(at.getMonth() + 1).padStart(2, "0")}/${String(at.getDate()).padStart(2, "0")}/${at.getFullYear()}`;
}

function describeRange(range: TimecardDateRange): string {
  return `${describeDate(range.start)} - ${describeDate(range.end)}`;
}

function describeMonthDays(visible: VisibleTimecardMonthDays): string {
  return `${visible.first.month}/${visible.first.day}-${visible.last.month}/${visible.last.day}`;
}

function assertValidDate(at: Date, label: string): void {
  if (!Number.isFinite(at.getTime())) throw new Error(`[timecard] ${label} is not a valid Date`);
}

function assertValidMonthDayBounds(value: TimecardMonthDay, label: string): void {
  if (TimecardMonthDaySchema.safeParse(value).success) return;
  throw new Error(`[timecard] impossible ${label} grid date ${value.month}/${value.day}`);
}

function composeMonthDay(value: TimecardMonthDay, year: number): Date | null {
  const composed = new Date(year, value.month - 1, value.day);
  if (composed.getFullYear() !== year || composed.getMonth() !== value.month - 1
    || composed.getDate() !== value.day) {
    return null;
  }
  return composed;
}

function visibleRangeCandidate(visible: VisibleTimecardMonthDays, startYear: number): TimecardDateRange | null {
  const firstOrdinal = visible.first.month * 100 + visible.first.day;
  const lastOrdinal = visible.last.month * 100 + visible.last.day;
  const endYear = lastOrdinal < firstOrdinal ? startYear + 1 : startYear;
  const start = composeMonthDay(visible.first, startYear);
  const end = composeMonthDay(visible.last, endYear);
  if (start === null || end === null) return null;
  const spanDays = calendarDaysBetween(start, end);
  if (spanDays < 0 || spanDays > MAX_PERIOD_SPAN_DAYS) return null;
  return { start, end };
}

function requireSingleVisibleRange(candidates: readonly TimecardDateRange[], detail: string): TimecardDateRange {
  const [only] = candidates;
  if (candidates.length !== 1 || only === undefined) {
    throw new Error(
      `[timecard] visible range ${detail} resolved to ${candidates.length} candidate periods - refusing to guess`,
    );
  }
  return only;
}

export function resolveCurrentVisibleTimecardRange(visible: VisibleTimecardMonthDays, clock: Clock): TimecardDateRange {
  const now = clock.now();
  assertValidDate(now, "current-period reference");
  assertValidMonthDayBounds(visible.first, "first visible");
  assertValidMonthDayBounds(visible.last, "last visible");
  const anchor = startOfDay(now);
  const candidates: TimecardDateRange[] = [];
  let composable = false;
  for (let year = now.getFullYear() - 1; year <= now.getFullYear() + 1; year++) {
    const candidate = visibleRangeCandidate(visible, year);
    if (candidate === null) continue;
    composable = true;
    if (startOfDay(candidate.start) <= anchor && anchor <= startOfDay(candidate.end)) {
      candidates.push(candidate);
    }
  }
  if (!composable) {
    throw new Error(`[timecard] impossible visible current period ${describeMonthDays(visible)}`);
  }
  if (candidates.length === 0) {
    throw new Error(
      `[timecard] visible current period ${describeMonthDays(visible)} does not contain ${describeDate(now)}`,
    );
  }
  return requireSingleVisibleRange(candidates, "for the current pay period");
}

export function resolvePreviousVisibleTimecardRange(visible: VisibleTimecardMonthDays, current: TimecardDateRange): TimecardDateRange {
  assertValidDate(current.start, "current range start");
  assertValidDate(current.end, "current range end");
  assertValidMonthDayBounds(visible.first, "first visible");
  assertValidMonthDayBounds(visible.last, "last visible");
  const currentStart = startOfDay(current.start);
  const candidates: TimecardDateRange[] = [];
  let composable = false;
  for (let year = current.start.getFullYear() - 1; year <= current.start.getFullYear(); year++) {
    const candidate = visibleRangeCandidate(visible, year);
    if (candidate === null) continue;
    composable = true;
    const end = startOfDay(candidate.end);
    const gapDays = calendarDaysBetween(candidate.end, current.start);
    if (end < currentStart && gapDays <= MAX_PERIOD_SPAN_DAYS) candidates.push(candidate);
  }
  if (!composable) {
    throw new Error(`[timecard] impossible visible previous period ${describeMonthDays(visible)}`);
  }
  return requireSingleVisibleRange(candidates, "before the verified current pay period");
}

export function formatTimecardDate(month: number, day: number, range: TimecardDateRange): string {
  const resolved = resolveTimecardDate(month, day, range);
  if (resolved === null) {
    throw new Error(
      `[timecard] ${month}/${day} falls outside the requested range ${describeRange(range)} in every candidate year - refusing to guess the year`,
    );
  }
  return resolved;
}

export function resolveTimecardDate(month: number, day: number, range: TimecardDateRange): string | null {
  assertValidDate(range.start, "range start");
  assertValidDate(range.end, "range end");
  assertValidMonthDayBounds({ month, day }, "parsed");
  const low = startOfDay(range.start);
  const high = startOfDay(range.end);
  if (low > high) {
    throw new Error(`[timecard] inverted date range ${describeRange(range)} while resolving ${month}/${day}`);
  }
  let composable = 0;
  const candidates: number[] = [];
  for (let year = range.start.getFullYear(); year <= range.end.getFullYear(); year++) {
    const composed = composeMonthDay({ month, day }, year);
    if (composed === null) continue;
    composable++;
    const at = composed.getTime();
    if (at >= low && at <= high) candidates.push(year);
  }
  if (composable === 0) {
    throw new Error(
      `[timecard] impossible date ${month}/${day} - no candidate year in ${describeRange(range)} has that calendar day`,
    );
  }
  if (candidates.length > 1) {
    throw new Error(
      `[timecard] ${month}/${day} is ambiguous within ${describeRange(range)} - candidate years ${candidates.join(", ")}; narrow the range`,
    );
  }
  const [resolved] = candidates;
  return resolved === undefined
    ? null
    : `${String(month).padStart(2, "0")}/${String(day).padStart(2, "0")}/${resolved}`;
}

export function didPeriodLabelSwitch(before: string, after: string, currentLabelPattern?: RegExp): boolean {
  const normalizedBefore = before.trim().toLowerCase();
  const normalizedAfter = after.trim().toLowerCase();
  if (normalizedBefore.length === 0 || normalizedAfter.length === 0) return false;
  if (normalizedBefore === normalizedAfter) return false;
  if (currentLabelPattern !== undefined && new RegExp(currentLabelPattern).test(after)) return false;
  return true;
}

export function assertPeriodLabelSwitched(before: string, after: string, currentLabelPattern?: RegExp): void {
  if (didPeriodLabelSwitch(before, after, currentLabelPattern)) return;
  throw new Error(
    `[timecard] pay-period switch is unverified - label went from ${JSON.stringify(before)} to ${JSON.stringify(after)}`,
  );
}
