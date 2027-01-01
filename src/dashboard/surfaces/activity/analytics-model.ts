import { useMemo, useState } from "react";
import type { ActivityPopulationRun } from "../../../models/dashboard/activity.js";
import { activityMedian } from "../../../rules/activity/activity-stats.js";
import type { ActivityDateRange } from "./activity-model.js";
import { formatDay, formatDuration, formatMonthDay, formatWeekday } from "../../lib/date-format.js";

export interface AnalyticsDayRow { date: string; done: number; failed: number; attention: number; seconds: number | null }
export interface AnalyticsWorkflow {
  id: string; label: string; done: number; failed: number; attention: number; typicalSeconds: number | null;
  failedAt: readonly { label: string; runs: number }[]; days: readonly AnalyticsDayRow[];
}
export interface AnalyticsData {
  running: number; typicalSeconds: number | null;
  workflows: readonly AnalyticsWorkflow[];
  assistant: { messages: readonly { date: string; count: number }[]; actions: readonly { date: string; proposed: number }[] };
  bucketTimes?: ReadonlyMap<string | undefined, ReadonlyMap<number, number>>;
}
export interface AnalyticsBucket { date: string; label: string; start: string; end: string; step: number; done: number; failed: number; attention: number; seconds: Record<string, number | null> }

const DAY = 86_400_000;
const MAX_DAILY_BARS = 31;
const MAX_BARS = 32;
const parse = (date: string) => Date.parse(`${date}T00:00:00.000Z`);
const iso = (time: number) => new Date(time).toISOString().slice(0, 10);

export const shiftDate = (date: string, days: number) => iso(parse(date) + days * DAY);
export const rangeDays = (range: ActivityDateRange) => (parse(range.to) - parse(range.from)) / DAY + 1;

export const finished = (counts: { done: number; failed: number; attention: number }) => counts.done + counts.failed + counts.attention;
export const RUNS_CHART_HEIGHT = 160;
export const SMALL_LINE_HEIGHT = 48;
export const rowTypicalSeconds = (row: AnalyticsWorkflow): number | null => finished(row) === 0 ? null : row.typicalSeconds;
type ChartPoint = { index: number; date: string };

export function useRunsInspection(source: AnalyticsData | undefined, workflow: string, { from, to }: ActivityDateRange) {
  const owner = useMemo(() => ({ source, workflow, from, to }), [source, workflow, from, to]);
  const [selection, setSelection] = useState<{ owner: typeof owner; point: ChartPoint } | null>(null);
  return {
    enabled: source !== undefined,
    active: source && selection?.owner === owner ? selection.point : null,
    select: (point: ChartPoint | null) => setSelection(owner.source && point ? { owner, point } : null),
  };
}

export type RunsInspection = ReturnType<typeof useRunsInspection>;

const bucketStep = (total: number) => total <= MAX_DAILY_BARS ? 1 : Math.max(7, Math.ceil(total / MAX_BARS));

export function bucketTimes(range: ActivityDateRange, population: readonly ActivityPopulationRun[]) {
  const step = bucketStep(rangeDays(range));
  const start = parse(range.from);
  const groups = new Map<string | undefined, Map<number, number[]>>();
  for (const run of population) {
    if (!run.terminal || run.durationMs === null || run.day < range.from || run.day > range.to) continue;
    const index = Math.floor((parse(run.day) - start) / DAY / step);
    for (const scope of [undefined, run.workflowId]) {
      const buckets = groups.get(scope) ?? new Map<number, number[]>();
      const samples = buckets.get(index) ?? [];
      samples.push(run.durationMs);
      buckets.set(index, samples);
      groups.set(scope, buckets);
    }
  }
  const result = new Map<string | undefined, Map<number, number>>();
  for (const [scope, buckets] of groups) {
    const times = new Map<number, number>();
    for (const [index, samples] of buckets) {
      const { medianMs } = activityMedian(samples);
      if (medianMs.state === "present") times.set(index, medianMs.value / 1000);
    }
    result.set(scope, times);
  }
  return result;
}

export function inspectedTime(data: AnalyticsData, bucket: AnalyticsBucket, index: number, scope?: string): number | null {
  if (!finished(bucket)) return null;
  if (data.bucketTimes) return data.bucketTimes.get(scope)?.get(index) ?? null;
  const times = Object.values(bucket.seconds);
  return bucket.start === bucket.end && times.length === 1 ? times[0] : null;
}

export function analyticsBuckets(range: ActivityDateRange, workflows: readonly AnalyticsWorkflow[]): AnalyticsBucket[] {
  const total = rangeDays(range);
  const step = bucketStep(total);
  const buckets: AnalyticsBucket[] = [];
  for (let offset = 0; offset < total; offset += step) {
    const start = shiftDate(range.from, offset);
    const end = shiftDate(range.from, Math.min(offset + step, total) - 1);
    const label = step === 1 && total <= 7 ? `${formatWeekday(new Date(parse(start)), "UTC", "short")} ${new Date(parse(start)).getUTCDate()}` : step > 7 ? formatDay(new Date(parse(start)), "UTC") : formatMonthDay(new Date(parse(start)), "UTC", "short");
    const bucket: AnalyticsBucket = { date: start === end ? formatDay(new Date(parse(start)), "UTC") : analyticsPeriodLabel({ from: start, to: end }), label, start, end, step, done: 0, failed: 0, attention: 0, seconds: {} };
    for (const workflow of workflows) {
      const days = workflow.days.filter(day => day.date >= start && day.date <= end);
      for (const day of days) { bucket.done += day.done; bucket.failed += day.failed; bucket.attention += day.attention; }
      const timed = days.flatMap(day => day.seconds === null ? [] : [day.seconds]);
      bucket.seconds[workflow.id] = timed.length === 0 ? null : timed.reduce((sum, value) => sum + value, 0) / timed.length;
    }
    buckets.push(bucket);
  }
  return buckets;
}
export const bucketCounts = (buckets: readonly AnalyticsBucket[], rows: readonly { date: string; count: number }[]): number[] =>
  buckets.map(bucket => rows.reduce((total, row) => row.date >= bucket.start && row.date <= bucket.end ? total + row.count : total, 0));
export function analyticsPeriodLabel(range: ActivityDateRange): string {
  const first = new Date(parse(range.from)), last = new Date(parse(range.to));
  if (range.from === range.to) return `${formatMonthDay(first, "UTC", "short")}, ${last.getUTCFullYear()}`;
  if (first.getUTCFullYear() !== last.getUTCFullYear()) {
    return `${formatMonthDay(first, "UTC", "short")}, ${first.getUTCFullYear()} – ${formatMonthDay(last, "UTC", "short")}, ${last.getUTCFullYear()}`;
  }
  const sameMonth = first.getUTCMonth() === last.getUTCMonth();
  return `${formatMonthDay(first, "UTC", "short")} – ${sameMonth ? last.getUTCDate() : formatMonthDay(last, "UTC", "short")}, ${last.getUTCFullYear()}`;
}

export const analyticsClock = (seconds: number | null) => seconds === null ? "—" : formatDuration(seconds);
export function countScale(max: number) {
  const top = Math.max(6, Math.ceil(max / 6) * 6);
  return { top, ticks: [top, top * 2 / 3, top / 3, 0].map(value => ({ value, label: String(value) })) };
}
