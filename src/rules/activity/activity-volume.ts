import { z } from "zod";
import type { ActivityVolumeGranularity } from "../../models/dashboard/activity.js";
import { IsoInstantSchema } from "../identity/ids.js";
import { isValidActivityTimeZone } from "./activity-time-zone.js";
import {
  MILLISECONDS_PER_HOUR, addDays, calendarMilliseconds, compareDate, daysInclusive, firstInstantOfLocalDate,
  formatCalendarDate, formatInstant, formatterForZone, parseValidRange, partsAt, type ActivityVolumeDateRange, type CalendarDate,
} from "./activity-calendar.js";

export const ACTIVITY_VOLUME_WEEK_STARTS_ON = 0;
export const ACTIVITY_VOLUME_MAX_YEAR_BUCKETS = 32;

const ExpandedYearInstantSchema = z.string().refine((value) => {
  if (!/^[+-]\d{6}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) return false;
  return Number.isFinite(Date.parse(value));
}, "must be an ISO date-time with an expanded year and explicit offset");
export const ActivityVolumeInstantSchema = z.union([IsoInstantSchema, ExpandedYearInstantSchema]);

type ActivityVolumeGranularityPolicy =
  | { kind: "hourly"; unit: "hour"; step: 1 }
  | { kind: "daily"; unit: "day"; step: 1 }
  | { kind: "weekly"; unit: "week"; weekStartsOn: 0 }
  | { kind: "monthly"; unit: "month"; step: 1 }
  | { kind: "yearly"; unit: "year"; yearsPerBucket: number };

interface ActivityVolumeInterval {
  start: string;
  endExclusive: string;
}

interface ActivityVolumeBucketBoundary {
  start: string;
  endExclusive: string;
}

interface ActivityVolumeBoundarySkeleton {
  timeZone: string;
  granularity: ActivityVolumeGranularity;
  interval: ActivityVolumeInterval;
  buckets: ActivityVolumeBucketBoundary[];
}

export function chooseActivityVolumeGranularity(range: ActivityVolumeDateRange): ActivityVolumeGranularityPolicy {
  const { from, to } = parseValidRange(range, "chooseActivityVolumeGranularity");
  const count = daysInclusive(from, to);
  if (count === 1) return { kind: "hourly", unit: "hour", step: 1 };
  if (count <= 31) return { kind: "daily", unit: "day", step: 1 };
  if (count <= 180) return { kind: "weekly", unit: "week", weekStartsOn: ACTIVITY_VOLUME_WEEK_STARTS_ON };
  if (count <= 730) return { kind: "monthly", unit: "month", step: 1 };
  return {
    kind: "yearly",
    unit: "year",
    yearsPerBucket: Math.max(1, Math.ceil((to.year - from.year + 1) / ACTIVITY_VOLUME_MAX_YEAR_BUCKETS)),
  };
}

function interval(start: number, endExclusive: number, formatter: Intl.DateTimeFormat): ActivityVolumeInterval {
  return { start: formatInstant(start, formatter), endExclusive: formatInstant(endExclusive, formatter) };
}

function clipBoundary(start: number, candidateEnd: number, intervalEnd: number, formatter: Intl.DateTimeFormat): ActivityVolumeBucketBoundary {
  return interval(start, Math.min(candidateEnd, intervalEnd), formatter);
}

function nextMonthStart(date: CalendarDate): CalendarDate {
  return date.month === 12 ? { year: date.year + 1, month: 1, day: 1 } : { year: date.year, month: date.month + 1, day: 1 };
}

type CalendarPolicy = Extract<ActivityVolumeGranularityPolicy, { kind: "weekly" | "monthly" | "yearly" }>;

function nextBoundary(date: CalendarDate, policy: CalendarPolicy): CalendarDate {
  if (policy.kind === "monthly") return nextMonthStart(date);
  if (policy.kind === "yearly") return { year: date.year + policy.yearsPerBucket, month: 1, day: 1 };
  const weekday = new Date(calendarMilliseconds(date)).getUTCDay();
  return addDays(date, weekday === ACTIVITY_VOLUME_WEEK_STARTS_ON ? 7 : 7 - weekday);
}

function makeBuckets(
  range: ActivityVolumeDateRange,
  granularity: ActivityVolumeGranularityPolicy,
  { overallStart, overallEnd }: { overallStart: number; overallEnd: number },
  formatter: Intl.DateTimeFormat,
): ActivityVolumeBucketBoundary[] {
  const { from, to } = parseValidRange(range);
  const boundaries: ActivityVolumeBucketBoundary[] = [];

  if (granularity.kind === "hourly") {
    for (let start = overallStart; start < overallEnd;) {
      const end = Math.min(start + MILLISECONDS_PER_HOUR, overallEnd);
      boundaries.push(interval(start, end, formatter));
      start = end;
    }
    return boundaries;
  }

  if (granularity.kind === "daily") {
    for (let date = from; compareDate(date, to) <= 0; date = addDays(date, 1)) {
      const next = addDays(date, 1);
      const start = firstInstantOfLocalDate(date, formatter);
      const end = firstInstantOfLocalDate(next, formatter);
      boundaries.push(clipBoundary(start, end, overallEnd, formatter));
    }
    return boundaries;
  }

  let boundaryDate = nextBoundary(from, granularity);
  let start = overallStart;
  while (start < overallEnd) {
    const end = compareDate(boundaryDate, addDays(to, 1)) >= 0
      ? overallEnd
      : firstInstantOfLocalDate(boundaryDate, formatter);
    boundaries.push(interval(start, Math.min(end, overallEnd), formatter));
    start = end;
    boundaryDate = nextBoundary(boundaryDate, granularity);
  }
  return boundaries;
}

export function buildActivityVolumeBoundarySkeleton(
  range: ActivityVolumeDateRange,
  timeZone: string,
): ActivityVolumeBoundarySkeleton {
  const { from, to } = parseValidRange(range, "buildActivityVolumeBoundarySkeleton");
  if (typeof timeZone !== "string" || !isValidActivityTimeZone(timeZone)) {
    throw new RangeError(`buildActivityVolumeBoundarySkeleton: invalid IANA time zone ${String(timeZone)}`);
  }
  const formatter = formatterForZone(timeZone);
  const policy = chooseActivityVolumeGranularity(range);
  const afterRange = addDays(to, 1);
  const startMilliseconds = firstInstantOfLocalDate(from, formatter);
  const endMilliseconds = firstInstantOfLocalDate(afterRange, formatter);
  if (startMilliseconds >= endMilliseconds) {
    throw new RangeError("buildActivityVolumeBoundarySkeleton: range has no positive duration in the reporting time zone");
  }
  const overall = interval(startMilliseconds, endMilliseconds, formatter);
  const buckets = makeBuckets(range, policy, { overallStart: startMilliseconds, overallEnd: endMilliseconds }, formatter);
  if (buckets.length === 0) {
    throw new RangeError("buildActivityVolumeBoundarySkeleton: range produced no volume buckets");
  }
  return { timeZone, granularity: policy.kind, interval: overall, buckets };
}

export function createActivityDatePartReader(timeZone: string): (instant: string) => string {
  if (typeof timeZone !== "string" || !isValidActivityTimeZone(timeZone)) {
    throw new RangeError(`createActivityDatePartReader: invalid IANA time zone ${String(timeZone)}`);
  }
  const formatter = formatterForZone(timeZone);
  return (instant: string): string => {
    if (typeof instant !== "string" || !ActivityVolumeInstantSchema.safeParse(instant).success) {
      throw new RangeError("activityDatePartAtInstant: instant must be an ISO date-time with an explicit offset");
    }
    const milliseconds = Date.parse(instant);
    if (!Number.isFinite(milliseconds)) throw new RangeError("activityDatePartAtInstant: instant is outside the supported date range");
    return formatCalendarDate(partsAt(milliseconds, formatter));
  };
}

export function activityDatePartAtInstant(instant: string, timeZone: string): string {
  if (typeof timeZone !== "string" || !isValidActivityTimeZone(timeZone)) {
    throw new RangeError(`activityDatePartAtInstant: invalid IANA time zone ${String(timeZone)}`);
  }
  return createActivityDatePartReader(timeZone)(instant);
}
