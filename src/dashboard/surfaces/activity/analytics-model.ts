import { useMemo, useState } from "react";
import { activityMedian } from "../../../rules/activity/activity-stats.js";
import type { ActivityPopulationRun } from "../../../models/dashboard/activity.js";
import type { ActivityDateRange } from "./activity-model.js";
import { formatDay, formatDuration, formatMonthDay, formatWeekday } from "../../lib/date-format.js";

export interface AnalyticsDayRow { date: string; done: number; failed: number; attention: number; seconds: number | null }
export interface AnalyticsWorkflow {
  id: string; label: string; done: number; failed: number; attention: number; typicalSeconds: number | null;
  failedAt: readonly { label: string; runs: number }[]; days: readonly AnalyticsDayRow[];
}
export interface AnalyticsData {
  running: number; typicalSeconds: number | null; bucketTimes?: ReturnType<typeof bucketTimes>;
  workflows: readonly AnalyticsWorkflow[];
  assistant: { messages: readonly { date: string; count: number }[]; actions: readonly { date: string; proposed: number }[] };
}
export interface AnalyticsBucket { date: string; label: string; start: string; end: string; step: number; done: number; failed: number; attention: number; typicalSeconds: number | null }

const DAY = 86_400_000;
const MAX_DAILY_BARS = 31;
const MAX_BARS = 32;
const parse = (date: string) => Date.parse(`${date}T00:00:00.000Z`);
const iso = (time: number) => new Date(time).toISOString().slice(0, 10);

export const shiftDate = (date: string, days: number) => iso(parse(date) + days * DAY);
export const rangeDays = (range: ActivityDateRange) => (parse(range.to) - parse(range.from)) / DAY + 1;

export const finished = (counts: { done: number; failed: number; attention: number }) => counts.done + counts.failed + counts.attention;
export const RUNS_CHART_HEIGHT = 224;
export const SMALL_LINE_HEIGHT = 48;
export const rowTypicalSeconds = (row: AnalyticsWorkflow): number | null => finished(row) === 0 ? null : row.typicalSeconds;
type InspectedPoint = { index: number; day: { date: string } };
export function useChartInspection(source: object | undefined, interval = "") {
  const { owner } = useMemo(() => ({ source, interval, owner: Symbol() }), [source, interval]);
  type Selection = { owner: typeof owner; point: InspectedPoint } | null;
  const [hover, hoverPoint] = useState<Selection>(null);
  const [keyboard, keyboardPoint] = useState<Selection>(null);
  const active = hover?.owner === owner ? hover.point : keyboard?.owner === owner ? keyboard.point : null;
  return {
    active, interval,
    setHover: (point: InspectedPoint | null) => hoverPoint(point && { owner, point }),
    setKeyboard: (point: InspectedPoint | null) => keyboardPoint(point && { owner, point }),
  };
}
export type ChartInspection = ReturnType<typeof useChartInspection>;

export function useRunsInspection(source: AnalyticsData | undefined, shown: ActivityDateRange, requested: ActivityDateRange, workflow: string) {
  return useChartInspection(source, `${shown.from}/${shown.to}/${requested.from}/${requested.to}/${workflow}`);
}
export const share = (count: number, total: number) => total === 0 ? "—" : `${Math.round(count / total * 100)}%`;

type Timing = Pick<ActivityPopulationRun, "workflowId" | "day" | "terminal" | "durationMs">;
const bucketStep = (total: number) => total <= MAX_DAILY_BARS ? 1 : Math.max(7, Math.ceil(total / MAX_BARS));

export function bucketTimes(range: ActivityDateRange, runs: readonly Timing[]) {
  const step = bucketStep(rangeDays(range));
  const start = parse(range.from);
  const samples = new Map<string | undefined, Map<number, number[]>>();
  for (const run of runs) {
    if (!run.terminal || run.durationMs === null || run.day < range.from || run.day > range.to) continue;
    const index = Math.floor((parse(run.day) - start) / DAY / step);
    for (const scope of [undefined, run.workflowId]) {
      const group = samples.get(scope) ?? new Map<number, number[]>();
      const values = group.get(index) ?? [];
      values.push(run.durationMs);
      group.set(index, values);
      samples.set(scope, group);
    }
  }
  const times = new Map<string | undefined, Map<number, number>>();
  for (const [scope, group] of samples) {
    const seconds = new Map<number, number>();
    for (const [index, values] of group) {
      const { medianMs } = activityMedian(values);
      if (medianMs.state === "present") seconds.set(index, medianMs.value / 1000);
    }
    times.set(scope, seconds);
  }
  return times;
}

export function analyticsBuckets(range: ActivityDateRange, workflows: readonly AnalyticsWorkflow[], times?: ReadonlyMap<number, number>): AnalyticsBucket[] {
  const total = rangeDays(range);
  const step = bucketStep(total);
  const buckets: AnalyticsBucket[] = [];
  for (let offset = 0; offset < total; offset += step) {
    const start = shiftDate(range.from, offset);
    const end = shiftDate(range.from, Math.min(offset + step, total) - 1);
    const label = step === 1 && total <= 7 ? `${formatWeekday(new Date(parse(start)), "UTC", "short")} ${new Date(parse(start)).getUTCDate()}` : step > 7 ? formatDay(new Date(parse(start)), "UTC") : formatMonthDay(new Date(parse(start)), "UTC", "short");
    const bucket: AnalyticsBucket = {
      date: analyticsPeriodLabel({ from: start, to: end }), label, start, end, step,
      done: 0, failed: 0, attention: 0, typicalSeconds: null,
    };
    const days = workflows.flatMap(workflow => workflow.days.filter(day => day.date >= start && day.date <= end));
    for (const day of days) {
      bucket.done += day.done;
      bucket.failed += day.failed;
      bucket.attention += day.attention;
    }
    if (finished(bucket)) {
      bucket.typicalSeconds = times ? times.get(buckets.length) ?? null : days.length === 1 ? days[0].seconds : null;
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
  if (first.getUTCFullYear() !== last.getUTCFullYear()) return `${formatDay(first, "UTC")} – ${formatDay(last, "UTC")}`;
  const sameMonth = first.getUTCMonth() === last.getUTCMonth();
  return `${formatMonthDay(first, "UTC", "short")} – ${sameMonth ? last.getUTCDate() : formatMonthDay(last, "UTC", "short")}, ${last.getUTCFullYear()}`;
}

export const analyticsClock = (seconds: number | null) => seconds === null ? "—" : formatDuration(seconds);
export function countScale(max: number) {
  const top = max <= 3 ? 3 : Math.ceil(max / 6) * 6;
  return { top, ticks: [top, top * 2 / 3, top / 3, 0].map(value => ({ value, label: String(value) })) };
}
