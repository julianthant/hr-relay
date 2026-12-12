import type { HeapBreakdown } from "./dashboard-checkpoint-heap.js";
import type { CheckpointLaunch } from "./dashboard-checkpoint-report.js";
import type { ScreenRead } from "./dashboard-checkpoint-screens.js";
import { percentiles } from "./logs-window-samples.js";

type CheckpointMeasure = {
  name: string; unit: "ms" | "MiB" | "count"; samples: readonly number[]; target?: { p: "p50" | "p95" | "max"; limit: number }; note?: string;
};

export function summarizeMeasure(measure: CheckpointMeasure) {
  const { name, unit, samples, target, note } = measure;
  if (!samples.every(Number.isFinite)) throw new Error(`checkpoint-sample-invalid: ${name}`);
  if (samples.length === 0) return { name, unit, runs: 0, target, over: false, note };
  const { p50, p95, range } = percentiles(samples);
  const observed = target === undefined ? undefined : target.p === "max" ? range[1] : target.p === "p50" ? p50 : p95;
  return { name, unit, runs: samples.length, p50, p95, min: range[0], max: range[1], target,
    over: target !== undefined && observed !== undefined && observed > target.limit };
}
type MeasureSummary = ReturnType<typeof summarizeMeasure>;

const cell = (value: number | undefined) => value === undefined ? "n/a" : value >= 100 ? value.toFixed(0) : value.toFixed(1);

export function checkpointTable(measures: readonly MeasureSummary[]): string {
  const rows = measures.map(row => {
    const target = row.target === undefined ? "" : `${row.target.p} ≤ ${String(row.target.limit)}`;
    const verdict = row.note ?? (row.target === undefined ? "" : row.runs === 0 ? "unmeasured" : row.over ? "over" : "met");
    return `| ${row.name} | ${row.unit} | ${cell(row.p50)} | ${cell(row.p95)} | ${cell(row.min)}–${cell(row.max)} | ${String(row.runs)} | ${target} | ${verdict} |`;
  });
  return ["| Measure | Unit | p50 | p95 | Range | Samples | Target | Verdict |", "| --- | --- | ---: | ---: | ---: | ---: | --- | --- |", ...rows].join("\n");
}

const MiB = 1024 * 1024;
export const outsideHeaps = (heap: HeapBreakdown) => heap.rssBytes - heap.heapTotalBytes - workerHeaps(heap);
const workerHeaps = (heap: HeapBreakdown) => heap.workers.reduce((sum, worker) => sum + worker.heapTotalBytes, 0);
function heapRows(at: string, readings: readonly (HeapBreakdown | null)[]): CheckpointMeasure[] {
  const heaps = readings.filter(heap => heap !== null);
  const row = (name: string, bytes: (heap: HeapBreakdown) => number): CheckpointMeasure => ({
    name: `${name} ${at}`, unit: "MiB",
    ...(heaps.length === readings.length ? { samples: heaps.map(heap => bytes(heap) / MiB) } : { samples: [], note: "unmeasured" }),
  });
  return [row("Backend main heap committed", heap => heap.heapTotalBytes), row("Backend worker heaps committed", workerHeaps),
    row("Backend RSS outside V8 heaps", outsideHeaps)];
}
const longest = (entries: readonly { ms: number }[]) => Math.max(0, ...entries.map(entry => entry.ms));

export const SEEDED_BUNDLE_RSS_TARGETS = Object.freeze({ readyMiB: 700, addedMiB: 600 });
type MeasureOptions = Readonly<{ skipped?: { screens: readonly string[]; note: string }; rssTargets?: typeof SEEDED_BUNDLE_RSS_TARGETS }>;

export function checkpointMeasures(launches: readonly CheckpointLaunch[], screens: readonly string[], options: MeasureOptions = {}): CheckpointMeasure[] {
  const { skipped, rssTargets } = options;
  const noted = (screen: string) => skipped?.screens.includes(screen) === true ? { note: skipped.note } : {};
  const rssTarget = (limit: number | undefined) => limit === undefined ? {} : { target: { p: "p95" as const, limit } };
  const each = (select: (launch: CheckpointLaunch) => number) => launches.map(select);
  const reads = (screen: string, read: ScreenRead["read"]) => launches.flatMap(launch =>
    launch.reads.filter(entry => entry.screen === screen && entry.read === read).map(entry => entry.ms));
  const streams = launches.flatMap(({ dayStream }) => dayStream === undefined ? [] : [dayStream.responseEpochMs - dayStream.requestEpochMs]);
  const queuePaint = launches.flatMap(launch => launch.reads.filter(entry => entry.screen === "Queue" && entry.read === "first")
    .map(entry => launch.backendReadyMs + entry.ms));
  return [
    { name: "Launch to backend ready", unit: "ms", samples: each(launch => launch.backendReadyMs), target: { p: "p95", limit: 1000 } },
    { name: "Launch to first Queue paint", unit: "ms", samples: queuePaint },
    { name: "First day stream, request to response", unit: "ms",
      samples: streams.length === launches.length ? streams : [] },
    ...screens.flatMap<CheckpointMeasure>(screen => [
      { name: `${screen} first read`, unit: "ms", samples: reads(screen, "first"), target: { p: "p95", limit: 1000 }, ...noted(screen) },
      { name: `${screen} warm read`, unit: "ms", samples: reads(screen, "warm"), target: { p: "p95", limit: 150 }, ...noted(screen) },
    ]),
    { name: "Backend stalls over 50 ms, ready to quit", unit: "count", samples: each(launch => launch.probe.stalls.length), target: { p: "max", limit: 0 } },
    { name: "Longest backend stall, ready to quit", unit: "ms", samples: each(launch => longest(launch.probe.stalls)), target: { p: "max", limit: 50 } },
    { name: "Browser long tasks over 50 ms", unit: "count", samples: each(launch => launch.longTasks.length), target: { p: "max", limit: 0 } },
    { name: "Longest browser long task", unit: "ms", samples: each(launch => longest(launch.longTasks)), target: { p: "max", limit: 50 } },
    { name: "Backend RSS at ready", unit: "MiB", samples: each(launch => launch.probe.rssReadyBytes / MiB), ...rssTarget(rssTargets?.readyMiB) },
    { name: "Backend RSS added, ready to quit (peak)", unit: "MiB", samples: each(launch => (launch.probe.rssPeakBytes - launch.probe.rssReadyBytes) / MiB),
      ...rssTarget(rssTargets?.addedMiB) },
    ...heapRows("at ready", launches.map(launch => launch.probe.heapReady)),
    ...heapRows("at peak RSS", launches.map(launch => launch.probe.heapPeak)),
    { name: "Quit time", unit: "ms", samples: each(launch => launch.probe.quitMs), target: { p: "p95", limit: 10_000 } },
    { name: "Quit to verified backup (detached finisher)", unit: "ms", samples: each(launch => launch.finisherMs) },
  ];
}
