import { z } from "zod";
import type { DayStreamTiming, ScreenRead } from "./dashboard-checkpoint-screens.js";
import type { CheckpointProbe } from "./dashboard-checkpoint-serve.js";
export { checkpointMeasures, checkpointTable, SEEDED_BUNDLE_RSS_TARGETS, summarizeMeasure } from "./dashboard-checkpoint-measures.js";

const frameFields = { functionName: z.string(), url: z.string(), lineNumber: z.int(), columnNumber: z.int() };
export const CallFrameSchema = z.strictObject({ ...frameFields, scriptId: z.string().optional() });
const CpuProfileSchema = z.strictObject({
  nodes: z.array(z.strictObject({
    id: z.int(), callFrame: CallFrameSchema, children: z.array(z.int()).optional(), hitCount: z.int().optional(), deoptReason: z.string().optional(),
    positionTicks: z.array(z.strictObject({ line: z.int(), ticks: z.int() })).optional(),
  })),
  startTime: z.number().nonnegative(), endTime: z.number().nonnegative(), samples: z.array(z.int()), timeDeltas: z.array(z.int()),
});
type CallFrame = Pick<z.infer<typeof CallFrameSchema>, keyof typeof frameFields>;
type ProfileNode = { parent?: number; callFrame: CallFrame };
type Stack = { callFrame: CallFrame; parent?: Stack };
type SampledProfile = { startUs: number; samples: { stack: Stack; atUs: number; delta: number }[] };
type RawProfile = { nodes: Map<number, ProfileNode>; startUs: number; endUs: number; samples: { id: number; delta: number }[] };
type InclusiveFunction = { name: string; ms: number };
export type CheckpointLaunch = {
  kind: "first-use" | "timed" | "relaunch" | "profiled"; launchEpochMs: number; backendReadyMs: number; probe: CheckpointProbe; finisherMs: number;
  reads: readonly ScreenRead[]; longTasks: readonly { atEpochMs: number; ms: number }[]; dayStream?: DayStreamTiming;
};
const idleFrames = new Set(["(root)", "(program)", "(idle)"]);

function defineNode(nodes: RawProfile["nodes"], id: number, node: ProfileNode): void {
  if (nodes.has(id)) throw new Error(`checkpoint-profile-node-duplicate: ${String(id)}`);
  nodes.set(id, node);
}

function pairedSamples(ids: number[], deltas: number[]) {
  if (ids.length !== deltas.length) throw new Error(`checkpoint-profile-delta-missing: ${ids.length > deltas.length ? "timeDeltas" : "samples"}[${String(Math.min(ids.length, deltas.length))}]`);
  return ids.map((id, index) => ({ id, delta: deltas[index] }));
}

function validateSamples(profile: RawProfile): SampledProfile {
  const { startUs, endUs } = profile;
  let at = startUs;
  if (endUs < at) throw new Error("checkpoint-profile-end-before-start");
  const resolved = new Map<number, Stack>();
  const roots = [...profile.nodes.values()].filter(node => node.parent === undefined);
  if (roots.length > 1) throw new Error("checkpoint-profile-root-conflict");
  const samples = profile.samples.map(({ id: sample, delta }, index) => {
    at += delta;
    if (at < startUs) throw new Error(`checkpoint-profile-sample-before-start: timeDeltas[${String(index)}]`);
    if (at > endUs) throw new Error(`checkpoint-profile-sample-after-end: timeDeltas[${String(index)}]`);
    const cached = resolved.get(sample);
    if (cached !== undefined) return { stack: cached, atUs: at };
    const path = new Map<number, CallFrame>();
    let id: number | undefined = sample;
    while (id !== undefined && !resolved.has(id)) {
      if (path.has(id)) throw new Error(`checkpoint-profile-cycle: ${String(id)}`);
      const node = profile.nodes.get(id);
      if (node === undefined) throw new Error(`checkpoint-profile-node-missing: ${String(id)}`);
      if (node.parent === undefined && node.callFrame.functionName !== "(root)") throw new Error("checkpoint-profile-root-invalid");
      path.set(id, node.callFrame);
      id = node.parent;
    }
    let stack = id === undefined ? undefined : resolved.get(id);
    for (const [key, callFrame] of [...path].reverse()) {
      stack = { callFrame, parent: stack };
      resolved.set(key, stack);
    }
    if (stack === undefined) throw new Error("checkpoint-profile-stack-missing");
    return { stack, atUs: at };
  });
  const ordered = samples.sort((a, b) => a.atUs - b.atUs);
  return { startUs, samples: ordered.map((sample, index) => ({ ...sample, delta: sample.atUs - (index === 0 ? startUs : ordered[index - 1].atUs) })) };
}

export function parseCpuProfile(value: unknown): SampledProfile {
  const parsed = CpuProfileSchema.safeParse(value);
  if (!parsed.success) throw new Error(`checkpoint-profile-invalid: ${parsed.error.issues.map(issue => issue.path.join(".")).join(", ")}`, { cause: parsed.error });
  const profile = parsed.data;
  const nodes = new Map<number, ProfileNode>();
  for (const node of profile.nodes) defineNode(nodes, node.id, { callFrame: node.callFrame });
  for (const node of profile.nodes) {
    if (!node.children) continue;
    for (const child of node.children) {
      const entry = nodes.get(child);
      if (entry === undefined) throw new Error("checkpoint-profile-child-missing");
      if (entry.parent !== undefined) throw new Error(`checkpoint-profile-parent-duplicate: ${String(child)}`);
      entry.parent = node.id;
    }
  }
  const samples = pairedSamples(profile.samples, profile.timeDeltas);
  if (!profile.samples.length) throw new Error("checkpoint-profile-samples-missing");
  return validateSamples({ nodes, startUs: profile.startTime, endUs: profile.endTime, samples });
}

export function frameLabel(frame: CallFrame, checkout: string): string | undefined {
  if (idleFrames.has(frame.functionName)) return undefined;
  const name = frame.functionName === "" ? "(anonymous)" : frame.functionName;
  if (frame.url === "") return name;
  const { lineNumber, columnNumber } = frame;
  const position = `:${String(lineNumber + 1)}:${String(columnNumber + 1)}`;
  const modules = frame.url.lastIndexOf("/node_modules/");
  if (modules >= 0) return `${name} (${frame.url.slice(modules + 1)}${position})`;
  const local = `file://${checkout}/`;
  if (frame.url.startsWith(local)) return `${name} (${frame.url.slice(local.length)}${frame.lineNumber === 0 ? "" : position})`;
  if (frame.url.startsWith("node:")) return `${name} (${frame.url}${position})`;
  if (frame.url.startsWith("http:")) return `${name} (${new URL(frame.url).pathname.slice(1)}${position})`;
  return `${name} (${frame.url.slice(frame.url.lastIndexOf("/") + 1)}${position})`;
}

export function topInclusive(profile: SampledProfile, options: {
  checkout: string; window?: { fromUs: number; toUs: number }; own?: (url: string) => boolean; limit?: number;
}): InclusiveFunction[] {
  const { checkout, window, own = () => true, limit = 8 } = options;
  const totals = new Map<string, { name: string; micros: number }>();
  profile.samples.forEach(({ stack, atUs, delta }) => {
    if (window !== undefined && (atUs < window.fromUs || atUs > window.toUs)) return;
    const seen = new Set<string>();
    for (let node: Stack | undefined = stack; node !== undefined; node = node.parent) {
      const { functionName, url, lineNumber, columnNumber } = node.callFrame;
      const name = own(url) ? frameLabel(node.callFrame, checkout) : undefined;
      const key = JSON.stringify([functionName, url, lineNumber, columnNumber]);
      if (name === undefined || seen.has(key)) continue;
      seen.add(key);
      const total = totals.get(key);
      if (total === undefined) totals.set(key, { name, micros: delta });
      else total.micros += delta;
    }
  });
  return [...totals.values()].sort((a, b) => b.micros - a.micros).slice(0, limit).map(({ name, micros }) => ({ name, ms: Math.round(micros / 100) / 10 }));
}

export function inclusiveList(title: string, functions: readonly InclusiveFunction[]): string {
  return [`**${title}**`, ...functions.map(entry => `- ${entry.ms.toFixed(1)} ms \`${entry.name}\``)].join("\n");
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

export const ownCode = (checkout: string) => (url: string) => url.startsWith(`file://${checkout}/`) && !url.includes("/node_modules/");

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
  const section = (title: string, fromUs: number, toUs: number) => inclusiveList(
    `Read lane ${name}, ${title} (${((toUs - fromUs) / 1000).toFixed(0)} ms)`, topInclusive(profile, { checkout, window: { fromUs, toUs }, limit: 14 }));
  const sections = [
    `Read lane ${name} started ${(laneStartEpochMs - launch.probe.readyEpochMs).toFixed(0)} ms after backend ready and ${(queue.startEpochMs - laneStartEpochMs).toFixed(0)} ms before the window load.`,
    section("from its start to the window load", profile.startUs, atUs(queue.startEpochMs)),
  ];
  const request = "first day stream, request to response", response = "day stream response to Queue visible";
  const stream = launch.dayStream;
  if (stream === undefined) sections.push(`**Read lane ${name}, ${request} (unmeasured)**`, `**Read lane ${name}, ${response} (unmeasured)**`);
  else sections.push(section(request, atUs(stream.requestEpochMs), atUs(stream.responseEpochMs)),
    section(response, atUs(stream.responseEpochMs), atUs(queue.endEpochMs)));
  return sections.join("\n\n");
}
