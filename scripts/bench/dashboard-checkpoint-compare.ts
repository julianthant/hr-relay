import type { summarizeMeasure } from "./dashboard-checkpoint-report.js";

type MeasureSummary = ReturnType<typeof summarizeMeasure>;
export type CompareSide = "base" | "head";
export type HostLoad = Readonly<{ cpus: number; oneMinute: { start?: number; peak?: number }; fiveMinute: { start?: number; peak?: number } }>;

export function pairLaunchOrder(pairs: number): CompareSide[] {
  return Array.from({ length: pairs }, (_, pair): CompareSide[] => pair % 2 === 0 ? ["base", "head"] : ["head", "base"]).flat();
}

const fixed = (value: number | undefined) => value === undefined ? "n/a" : value.toFixed(2);

export function hostLoadLine({ cpus, oneMinute, fiveMinute }: HostLoad): string {
  return `Host load on ${String(cpus)} CPUs: 1-minute ${fixed(oneMinute.start)} at start and ${fixed(oneMinute.peak)} at peak; 5-minute ${fixed(fiveMinute.start)} at start and ${fixed(fiveMinute.peak)} at peak.`;
}

const cell = (value: number | undefined) => value === undefined ? "n/a" : value >= 100 ? value.toFixed(0) : value.toFixed(1);
const range = (row: MeasureSummary) => `${cell(row.min)}–${cell(row.max)}`;

function difference(base: MeasureSummary, head: MeasureSummary): string {
  const note = base.note ?? head.note;
  if (note !== undefined) return note;
  if (base.min === undefined || base.max === undefined || head.min === undefined || head.max === undefined) return "unmeasured";
  if (base.min <= head.max && head.min <= base.max) return "no measurable difference";
  return head.max < base.min ? "head lower" : "head higher";
}

export function comparisonTable(base: readonly MeasureSummary[], head: readonly MeasureSummary[]): string {
  const rows = base.map(before => {
    const after = head.find(row => row.name === before.name);
    if (after === undefined) throw new Error("checkpoint-compare-measure-missing");
    return `| ${before.name} | ${before.unit} | ${cell(before.p50)} | ${cell(before.p95)} | ${range(before)} | ${String(before.runs)} | ${cell(after.p50)} | ${cell(after.p95)} | ${range(after)} | ${String(after.runs)} | ${difference(before, after)} |`;
  });
  if (head.length !== base.length) throw new Error("checkpoint-compare-measure-missing");
  return ["| Measure | Unit | Base p50 | Base p95 | Base range | Base samples | Head p50 | Head p95 | Head range | Head samples | Difference |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |", ...rows].join("\n");
}
