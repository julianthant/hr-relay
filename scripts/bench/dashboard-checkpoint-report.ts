import { z } from "zod";
import type { HeapBreakdown } from "./dashboard-checkpoint-heap.js";
import type { DayStreamTiming, ScreenRead } from "./dashboard-checkpoint-screens.js";
import type { CheckpointProbe } from "./dashboard-checkpoint-serve.js";
import { percentiles } from "./logs-window-samples.js";

const CallFrameSchema = z.object({ functionName: z.string().default(""), url: z.string().default(""), lineNumber: z.number().optional(), columnNumber: z.number().optional() });
const CpuProfileSchema = z.object({
  nodes: z.array(z.object({ id: z.int(), callFrame: CallFrameSchema, children: z.array(z.int()).optional() })),
  startTime: z.number(), samples: z.array(z.int()), timeDeltas: z.array(z.number()),
});
const TraceEventSchema = z.object({ name: z.string(), id: z.union([z.string(), z.number()]).optional(), pid: z.number().optional(), args: z.unknown().optional() });
const TraceStartSchema = z.object({ data: z.object({ startTime: z.number() }) });
const TraceChunkSchema = z.object({ data: z.object({
  cpuProfile: z.object({
    nodes: z.array(z.object({ id: z.int(), parent: z.int().optional(), callFrame: CallFrameSchema })).optional(),
    samples: z.array(z.int()).optional(),
  }).optional(),
  timeDeltas: z.array(z.number()).optional(),
}) });

type CallFrame = z.infer<typeof CallFrameSchema>;
type ProfileNode = { parent?: number; callFrame: CallFrame };
type SampledProfile = { nodes: Map<number, ProfileNode>; startUs: number; samples: number[]; timeDeltas: number[] };
type InclusiveFunction = { name: string; ms: number };
export type CheckpointLaunch = {
  kind: "first-use" | "timed" | "relaunch" | "profiled"; launchEpochMs: number; backendReadyMs: number; probe: CheckpointProbe; finisherMs: number;
  reads: readonly ScreenRead[]; longTasks: readonly { atEpochMs: number; ms: number }[]; dayStream?: DayStreamTiming;
};
type CheckpointMeasure = {
  name: string; unit: "ms" | "MiB" | "count"; samples: readonly number[]; target?: { p: "p50" | "p95" | "max"; limit: number }; note?: string;
};

const idleFrames = new Set(["(root)", "(program)", "(idle)"]);

function validateSamples(profile: SampledProfile): void {
  if (profile.samples.length !== profile.timeDeltas.length) throw new Error("checkpoint-profile-delta-missing");
  const validated = new Set<number>();
  for (const sample of profile.samples) {
    if (validated.has(sample)) continue;
    const path = new Set<number>();
    let id: number | undefined = sample;
    while (id !== undefined && !validated.has(id)) {
      if (path.has(id)) throw new Error(`checkpoint-profile-cycle: ${String(id)}`);
      const node = profile.nodes.get(id);
      if (node === undefined) throw new Error(`checkpoint-profile-node-missing: ${String(id)}`);
      path.add(id);
      id = node.parent;
    }
    for (const ancestor of path) validated.add(ancestor);
  }
}

export function parseCpuProfile(value: unknown): SampledProfile {
  const profile = CpuProfileSchema.parse(value);
  const nodes = new Map<number, ProfileNode>(profile.nodes.map(node => [node.id, { callFrame: node.callFrame }]));
  for (const node of profile.nodes) {
    if (!node.children) continue;
    for (const child of node.children) {
      const entry = nodes.get(child);
      if (entry === undefined) throw new Error("checkpoint-profile-child-missing");
      entry.parent = node.id;
    }
  }
  const result = { nodes, startUs: profile.startTime, samples: profile.samples, timeDeltas: profile.timeDeltas };
  validateSamples(result);
  if (!result.samples.length) throw new Error("checkpoint-profile-samples-missing");
  return result;
}

function sampledMs(profile: SampledProfile): number {
  let total = 0;
  profile.samples.forEach((id, index) => {
    if (!idleFrames.has(profile.nodes.get(id)?.callFrame.functionName ?? "")) total += profile.timeDeltas[index];
  });
  return total / 1000;
}

export function parseTraceProfile(events: readonly unknown[]): SampledProfile {
  const profiles = new Map<string, SampledProfile>();
  for (const raw of events) {
    const event = TraceEventSchema.safeParse(raw);
    if (!event.success || (event.data.name !== "Profile" && event.data.name !== "ProfileChunk")) continue;
    const key = `${String(event.data.pid)}:${String(event.data.id)}`;
    const profile = profiles.get(key) ?? { nodes: new Map<number, ProfileNode>(), startUs: 0, samples: [], timeDeltas: [] };
    profiles.set(key, profile);
    if (event.data.name === "Profile") {
      profile.startUs = TraceStartSchema.parse(event.data.args).data.startTime;
      continue;
    }
    const { cpuProfile, timeDeltas } = TraceChunkSchema.parse(event.data.args).data;
    cpuProfile?.nodes?.forEach(node => profile.nodes.set(node.id, { parent: node.parent, callFrame: node.callFrame }));
    if (cpuProfile?.samples) profile.samples.push(...cpuProfile.samples);
    if (timeDeltas) profile.timeDeltas.push(...timeDeltas);
  }
  for (const profile of profiles.values()) validateSamples(profile);
  const busiest = [...profiles.values()].filter(profile => profile.samples.length > 0).sort((a, b) => sampledMs(b) - sampledMs(a))[0];
  if (busiest === undefined) throw new Error("checkpoint-trace-profile-missing");
  return busiest;
}

export function frameLabel(frame: CallFrame, checkout: string): string | undefined {
  if (idleFrames.has(frame.functionName)) return undefined;
  const name = frame.functionName === "" ? "(anonymous)" : frame.functionName;
  if (frame.url === "") return name;
  const { lineNumber = 0, columnNumber = 0 } = frame;
  const position = `:${String(lineNumber + 1)}:${String(columnNumber + 1)}`;
  const modules = frame.url.lastIndexOf("/node_modules/");
  if (modules >= 0) return `${name} (${frame.url.slice(modules + 1)}${position})`;
  const local = `file://${checkout}/`;
  if (frame.url.startsWith(local)) return `${name} (${frame.url.slice(local.length)}${frame.lineNumber === 0 ? "" : position})`;
  if (frame.url.startsWith("node:")) return `${name} (${frame.url}${position})`;
  if (frame.url.startsWith("http:")) return `${name} (${new URL(frame.url).pathname.slice(1)}${position})`;
  return `${name} (${frame.url.slice(frame.url.lastIndexOf("/") + 1)}${position})`;
}

function addSample(totals: Map<string, number>, label: string, amount: number): void {
  const prior = totals.get(label);
  totals.set(label, prior === undefined ? amount : prior + amount);
}

export function topInclusive(profile: SampledProfile, options: {
  checkout: string; window?: { fromUs: number; toUs: number }; own?: (url: string) => boolean; limit?: number;
}): InclusiveFunction[] {
  const { checkout, window, own = () => true, limit = 8 } = options;
  const totals = new Map<string, number>();
  let at = profile.startUs;
  profile.samples.forEach((id, index) => {
    const delta = profile.timeDeltas[index];
    at += delta;
    if (window !== undefined && (at < window.fromUs || at > window.toUs)) return;
    const seen = new Set<string>();
    for (let node = profile.nodes.get(id); node !== undefined; node = node.parent === undefined ? undefined : profile.nodes.get(node.parent)) {
      const label = own(node.callFrame.url) ? frameLabel(node.callFrame, checkout) : undefined;
      if (label === undefined || seen.has(label)) continue;
      seen.add(label);
      addSample(totals, label, delta);
    }
  });
  return [...totals].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([name, micros]) => ({ name, ms: Math.round(micros / 100) / 10 }));
}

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

export function inclusiveList(title: string, functions: readonly InclusiveFunction[]): string {
  return [`**${title}**`, ...functions.map(entry => `- ${entry.ms.toFixed(1)} ms \`${entry.name}\``)].join("\n");
}

const MiB = 1024 * 1024;
const outsideHeaps = (heap: HeapBreakdown) => heap.rssBytes - heap.heapTotalBytes - workerHeaps(heap);
const workerHeaps = (heap: HeapBreakdown) => heap.workers.reduce((sum, worker) => sum + worker.heapTotalBytes, 0);
const heapMoments: readonly (readonly [string, (launch: CheckpointLaunch) => HeapBreakdown])[] = [
  ["at ready", launch => launch.probe.heapReady], ["at peak RSS", launch => launch.probe.heapPeak],
];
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
  const queuePaint = launches.flatMap(launch => launch.reads.filter(entry => entry.screen === "Queue" && entry.read === "first")
    .map(entry => launch.backendReadyMs + entry.ms));
  return [
    { name: "Launch to backend ready", unit: "ms", samples: each(launch => launch.backendReadyMs), target: { p: "p95", limit: 1000 } },
    { name: "Launch to first Queue paint", unit: "ms", samples: queuePaint },
    { name: "First day stream, request to response", unit: "ms",
      samples: launches.flatMap(({ dayStream }) => dayStream === undefined ? [] : [dayStream.responseEpochMs - dayStream.requestEpochMs]) },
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
    ...heapMoments.flatMap<CheckpointMeasure>(([at, heap]) => [
      { name: `Backend main heap committed ${at}`, unit: "MiB", samples: each(launch => heap(launch).heapTotalBytes / MiB) },
      { name: `Backend worker heaps committed ${at}`, unit: "MiB", samples: each(launch => workerHeaps(heap(launch)) / MiB) },
      { name: `Backend RSS outside V8 heaps ${at}`, unit: "MiB", samples: each(launch => outsideHeaps(heap(launch)) / MiB) },
    ]),
    { name: "Quit time", unit: "ms", samples: each(launch => launch.probe.quitMs), target: { p: "p95", limit: 10_000 } },
    { name: "Quit to verified backup (detached finisher)", unit: "ms", samples: each(launch => launch.finisherMs) },
  ];
}

export function backendWindows(launch: CheckpointLaunch): { title: string; fromEpochMs: number; toEpochMs: number }[] {
  const stalls = [...launch.probe.stalls].sort((a, b) => b.ms - a.ms).slice(0, 3);
  return [
    { title: "Launch to backend ready", fromEpochMs: launch.launchEpochMs, toEpochMs: launch.probe.readyEpochMs },
    ...launch.reads.filter(entry => entry.read === "first").map(entry => (
      { title: `${entry.screen} first read`, fromEpochMs: entry.startEpochMs, toEpochMs: entry.endEpochMs })),
    ...stalls.map(stall => ({ title: `Backend stall of ${stall.ms.toFixed(0)} ms`, fromEpochMs: stall.atEpochMs - stall.ms, toEpochMs: stall.atEpochMs })),
    { title: "Quit", fromEpochMs: Math.max(...launch.reads.map(entry => entry.endEpochMs)), toEpochMs: Number.POSITIVE_INFINITY },
  ];
}

const ownCode = (checkout: string) => (url: string) => url.startsWith(`file://${checkout}/`) && !url.includes("/node_modules/");

export function backendAttribution(launch: CheckpointLaunch, profile: SampledProfile, checkout: string): string {
  const start = launch.probe.profileStartEpochMs;
  if (start === undefined) throw new Error("checkpoint-profile-start-missing");
  const own = ownCode(checkout);
  return backendWindows(launch).map(({ title, fromEpochMs, toEpochMs }) => inclusiveList(`${title}: backend main thread, own code`, topInclusive(profile, {
    checkout, own, window: { fromUs: profile.startUs + (fromEpochMs - start) * 1000, toUs: profile.startUs + (toEpochMs - start) * 1000 },
  }))).join("\n\n");
}

export function laneAttribution(launch: CheckpointLaunch, lane: { name: string; profile: SampledProfile }, input: { backendStartUs: number; checkout: string }): string {
  const start = launch.probe.profileStartEpochMs, queue = launch.reads.find(entry => entry.screen === "Queue" && entry.read === "first");
  if (start === undefined) throw new Error("checkpoint-profile-start-missing");
  if (queue === undefined) throw new Error("checkpoint-queue-read-missing");
  const { name, profile } = lane, { checkout } = input;
  const atUs = (epochMs: number) => input.backendStartUs + (epochMs - start) * 1000;
  const laneStartEpochMs = start + (profile.startUs - input.backendStartUs) / 1000;
  const stream = launch.dayStream ?? { requestEpochMs: queue.startEpochMs, responseEpochMs: queue.endEpochMs };
  const sections = [
    { title: "from its start to the window load", fromUs: profile.startUs, toUs: atUs(queue.startEpochMs) },
    { title: "first day stream, request to response", fromUs: atUs(stream.requestEpochMs), toUs: atUs(stream.responseEpochMs) },
    { title: "day stream response to Queue visible", fromUs: atUs(stream.responseEpochMs), toUs: atUs(queue.endEpochMs) },
  ];
  return [`Read lane ${name} started ${(laneStartEpochMs - launch.probe.readyEpochMs).toFixed(0)} ms after backend ready and ${(queue.startEpochMs - laneStartEpochMs).toFixed(0)} ms before the window load.`,
    ...sections.map(({ title, fromUs, toUs }) => inclusiveList(`Read lane ${name}, ${title} (${((toUs - fromUs) / 1000).toFixed(0)} ms)`,
      topInclusive(profile, { checkout, window: { fromUs, toUs }, limit: 14 })))].join("\n\n");
}

type HeapNode = { callFrame: CallFrame; selfSize: number; children: HeapNode[] };
const HeapNodeSchema: z.ZodType<HeapNode> = z.lazy(() => z.object({ callFrame: CallFrameSchema, selfSize: z.number(), children: z.array(HeapNodeSchema) }));
const HeapProfileSchema = z.object({ head: HeapNodeSchema });
const mib = (value: number) => `${(value / MiB).toFixed(1)} MiB`;

export function heapSites(value: unknown, checkout: string, limit = 6) {
  const own = ownCode(checkout), inclusive = new Map<string, number>(), self = new Map<string, number>();
  let totalBytes = 0;
  const visit = (node: HeapNode, stack: readonly string[]): void => {
    const label = frameLabel(node.callFrame, checkout);
    const next = label !== undefined && own(node.callFrame.url) && !stack.includes(label) ? [...stack, label] : stack;
    totalBytes += node.selfSize;
    addSample(self, label ?? "(root)", node.selfSize);
    for (const entry of next) addSample(inclusive, entry, node.selfSize);
    for (const child of node.children) visit(child, next);
  };
  visit(HeapProfileSchema.parse(value).head, []);
  const top = (sizes: Map<string, number>) => [...sizes].filter(entry => entry[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, limit)
    .map(([name, size]) => `- ${mib(size)} \`${name}\``);
  return { totalBytes, inclusive: top(inclusive), self: top(self) };
}

export function heapBreakdownList(title: string, heap: HeapBreakdown): string {
  return [`**${title}: RSS ${mib(heap.rssBytes)}**`,
    `- main thread: heap ${mib(heap.heapUsedBytes)} used of ${mib(heap.heapTotalBytes)} committed, external ${mib(heap.externalBytes)}, of which array buffers ${mib(heap.arrayBuffersBytes)}`,
    ...heap.workers.map(worker => `- ${worker.name}: heap ${mib(worker.heapUsedBytes)} used of ${mib(worker.heapTotalBytes)} committed, external ${mib(worker.externalBytes)}`),
    `- outside the V8 heaps: ${mib(outsideHeaps(heap))}`].join("\n");
}

export function heapAttribution(profiles: readonly { moment: string; thread: string; profile: unknown }[], checkout: string): string {
  return profiles.map(({ moment, thread, profile }) => {
    const sites = heapSites(profile, checkout);
    return [`**Live heap at ${moment}, ${thread}: ${mib(sites.totalBytes)} sampled**`, "Own code, inclusive:", ...sites.inclusive,
      "Allocating function, self:", ...sites.self].join("\n");
  }).join("\n\n");
}
