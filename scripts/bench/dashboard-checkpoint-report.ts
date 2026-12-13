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
const TraceEventSchema = z.strictObject({
  name: z.enum(["Profile", "ProfileChunk"]), pid: z.int().nonnegative(), id: z.union([z.string().regex(/^\S+$/u), z.int().nonnegative()]),
  args: z.unknown(), cat: z.string().optional(), ph: z.string().optional(), tid: z.int().optional(), ts: z.number().optional(), tts: z.number().optional(),
});
const TraceStartSchema = z.strictObject({ data: z.strictObject({ startTime: z.number().nonnegative(), source: z.string().optional() }) });
const traceFrameDefaults = { url: z.string().default(""), lineNumber: z.int().default(-1), columnNumber: z.int().default(-1) };
const TraceNodeSchema = z.strictObject({
  id: z.int().positive(), parent: z.int().positive().optional(), deoptReason: z.string().optional(),
  callFrame: z.strictObject({ functionName: z.string(), ...traceFrameDefaults, scriptId: z.int().optional(), codeType: z.string().optional() }),
});
const TraceChunkSchema = z.strictObject({ data: z.union([
  z.strictObject({
    source: z.string().optional(), lines: z.array(z.int()).optional(), columns: z.array(z.int()).optional(),
    cpuProfile: z.strictObject({
      nodes: z.array(TraceNodeSchema).optional(), samples: z.array(z.int().positive()).optional(),
      trace_ids: z.record(z.string(), z.int()).optional(),
    }),
    timeDeltas: z.array(z.int()).optional(),
  }),
  z.strictObject({ source: z.string().optional(), endTime: z.number().nonnegative() }),
  z.strictObject({ source: z.string() }),
]) });

type CallFrame = Pick<z.infer<typeof CallFrameSchema>, keyof typeof frameFields>;
type ProfileNode = { parent?: number; callFrame: CallFrame };
type Stack = { callFrame: CallFrame; parent?: Stack };
type SampledProfile = { startUs: number; samples: { stack: Stack; atUs: number; delta: number }[] };
type RawProfile = { nodes: Map<number, ProfileNode>; startUs?: number; endUs?: number; samples: { id: number; delta: number }[] };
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
  if (startUs === undefined) throw new Error("checkpoint-profile-start-missing");
  let at = startUs;
  if (endUs !== undefined && endUs < at) throw new Error("checkpoint-profile-end-before-start");
  const resolved = new Map<number, Stack>();
  const roots = [...profile.nodes.values()].filter(node => node.parent === undefined);
  if (roots.length > 1) throw new Error("checkpoint-profile-root-conflict");
  const samples = profile.samples.map(({ id: sample, delta }, index) => {
    at += delta;
    if (at < startUs) throw new Error(`checkpoint-profile-sample-before-start: timeDeltas[${String(index)}]`);
    if (endUs !== undefined && at > endUs) throw new Error(`checkpoint-profile-sample-after-end: timeDeltas[${String(index)}]`);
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

function sampledMs(profile: SampledProfile): number {
  let total = 0;
  for (const { stack, delta } of profile.samples) {
    if (!idleFrames.has(stack.callFrame.functionName)) total += delta;
  }
  return total / 1000;
}

function appendTraceSamples(profile: RawProfile, samples?: number[], deltas?: number[]): void {
  if (samples === undefined && deltas === undefined) return;
  if (samples === undefined || deltas === undefined) throw new Error("checkpoint-profile-delta-missing");
  for (const sample of pairedSamples(samples, deltas)) profile.samples.push(sample);
}

function appendChunk(profile: RawProfile, args: unknown): void {
  const chunk = TraceChunkSchema.safeParse(args);
  if (!chunk.success) throw new Error("checkpoint-trace-chunk-invalid", { cause: chunk.error });
  const data = chunk.data.data;
  if ("endTime" in data) {
    if (profile.endUs !== undefined) throw new Error("checkpoint-profile-end-duplicate");
    profile.endUs = data.endTime;
    return;
  }
  if (!("cpuProfile" in data)) return;
  if (profile.endUs !== undefined) throw new Error("checkpoint-profile-chunk-after-end");
  const { nodes, samples } = data.cpuProfile;
  appendTraceSamples(profile, samples, data.timeDeltas);
  if (!nodes?.length && !samples?.length) throw new Error("checkpoint-trace-chunk-empty");
  nodes?.forEach(({ id, parent, callFrame }) => {
    defineNode(profile.nodes, id, { parent, callFrame });
  });
}

function isProfileEvent(raw: unknown): boolean {
  if (raw === null || typeof raw !== "object" || !("name" in raw) || typeof raw.name !== "string") throw new Error("checkpoint-trace-event-invalid");
  return raw.name === "Profile" || raw.name === "ProfileChunk";
}

export function parseTraceProfile(events: readonly unknown[]): SampledProfile {
  const profiles = new Map<string, RawProfile>();
  for (const raw of events) {
    if (!isProfileEvent(raw)) continue;
    const event = TraceEventSchema.safeParse(raw);
    if (!event.success) throw new Error("checkpoint-profile-identity-invalid", { cause: event.error });
    const { name, args, pid, id } = event.data;
    const key = JSON.stringify([pid, id]);
    const profile: RawProfile = profiles.get(key) ?? { nodes: new Map<number, ProfileNode>(), samples: [] };
    profiles.set(key, profile);
    if (name === "ProfileChunk") appendChunk(profile, args);
    else {
      if (profile.startUs !== undefined) throw new Error("checkpoint-profile-start-duplicate");
      const start = TraceStartSchema.safeParse(args);
      if (!start.success) throw new Error("checkpoint-profile-start-invalid", { cause: start.error });
      profile.startUs = start.data.data.startTime;
    }
  }
  const validated = [...profiles.values()].map(validateSamples);
  for (const [key, profile] of profiles) {
    if (!profile.samples.length) throw new Error(`checkpoint-trace-profile-missing: samples-missing ${key}`);
    if (profile.endUs === undefined) throw new Error(`checkpoint-profile-end-missing: ${key}`);
  }
  const busiest = validated.sort((a, b) => sampledMs(b) - sampledMs(a))[0];
  if (busiest === undefined) throw new Error("checkpoint-trace-profile-missing");
  return busiest;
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
