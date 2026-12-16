import { runBench, trials } from "./bench-result.js";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Worker } from "node:worker_threads";
import { z } from "zod";
import type { DashboardReadLanes, LaneReadDefinition } from "../../src/backend/storage/sqlite/dashboard-read-host.js";
import { machineMonotonicMs, systemClock } from "../../src/rules/time/clock.js";

export const READY_LIMIT_MS = 5_000;
export const ADDED_RSS_LIMIT_BYTES = 350 * 1024 * 1024;
const FIRST_READ_LIMIT_MS = 1_000;

const ENTRY_URL = new URL("../../src/backend/app/composition/dashboard/read-lane-entry.ts", import.meta.url);
export const G2_LIMITS = { readyMs: READY_LIMIT_MS, addedRssMiB: ADDED_RSS_LIMIT_BYTES / 1024 / 1024, firstReadMs: FIRST_READ_LIMIT_MS };

const FIRST_READ_CATALOG = [
  { id: "../../../runs/queries/bootstrap.js", group: "navigation", name: "authority-meta" },
  { id: "./activity.js", group: "navigation", name: "activity" },
  { id: "./queue.js", group: "navigation", name: "dashboard-queue-day" },
  { id: "./run-detail.js", group: "navigation", name: "run-detail" },
  { id: "./settings.js", group: "navigation", name: "settings-store-part" },
  { id: "../../../runs/queries/calendar.js", group: "search", name: "calendar" },
  { id: "./assistant-failure-patterns.js", group: "search", name: "assistant-failure-patterns" },
  { id: "./shell.js", group: "search", name: "search-page" },
] as const;

type LaneGroup = (typeof FIRST_READ_CATALOG)[number]["group"];
type LaneName = (typeof FIRST_READ_CATALOG)[number]["name"];
type ReadLanes = { read<Args>(definition: LaneReadDefinition<Args, unknown>, args: Args, options?: Parameters<DashboardReadLanes["read"]>[2]): Promise<unknown> };
type ReadHost = ReadLanes & Pick<DashboardReadLanes, "ready" | "close">;
type RunHistory = { authority: { runs: { listPage(page: { offset: number; limit: number }): readonly { envelope: { runId: string } }[] } } };
type Ctx = { runId: string; day: string; signingKey: string };
type Probe = { id: string; group: LaneGroup; read: (lanes: ReadLanes, ctx: Ctx) => Promise<void> };

export function firstReadLaneIds(): readonly string[] {
  return FIRST_READ_CATALOG.map(row => row.id);
}

function loaderLanes(source = readFileSync(ENTRY_URL, "utf8")): readonly { id: string; group: LaneGroup }[] {
  let group: LaneGroup | undefined;
  const lanes: { id: string; group: LaneGroup }[] = [];
  for (const line of source.split("\n")) {
    if (line.startsWith("const navigation ")) group = "navigation";
    else if (line.startsWith("const search ")) group = "search";
    const id = /import\.meta\.resolve\("([^"]+)"\)/u.exec(line)?.[1];
    if (id === undefined) continue;
    if (group === undefined) throw new Error("read-lanes-loader-group-missing");
    lanes.push({ id, group });
  }
  if (lanes.length === 0) throw new Error("read-lanes-loader-empty");
  return lanes;
}

function firstReadGroup(shape: "A" | "B"): LaneGroup {
  return shape === "A" ? "navigation" : "search";
}

export function g2Limiters(shape: "A" | "B", runs: readonly { readyMs: number; addedRssBytes: number; firstReads: Readonly<Record<string, number>> }[]): string[] {
  if (!runs.length) throw new Error("read-lanes-startup-samples-missing");
  const group = firstReadGroup(shape);
  const expected = loaderLanes().filter(lane => lane.group === group);
  if (!expected.length) throw new Error("read-lanes-first-read-missing");
  for (const { id } of expected) {
    runBench(`read-lanes-first-read-missing: ${id}`, { samples: trials(runs.length) }, { samples: runs.map(run => run.firstReads[id]) });
  }
  for (const run of runs) {
    if (!Number.isFinite(run.readyMs)) throw new Error("read-lanes-readyMs-missing");
    if (!Number.isFinite(run.addedRssBytes)) throw new Error("read-lanes-addedRssBytes-missing");
    if (Object.keys(run.firstReads).length !== expected.length) throw new Error("read-lanes-first-read-unknown");
  }
  return [
    ...(runs.some(run => run.readyMs > READY_LIMIT_MS) ? ["ready-time"] : []),
    ...(runs.some(run => run.addedRssBytes > ADDED_RSS_LIMIT_BYTES) ? ["added-rss"] : []),
    ...(runs.some(run => Object.values(run.firstReads).some(ms => ms > FIRST_READ_LIMIT_MS)) ? ["first-read"] : []),
  ];
}

export function collectFirstReads(results: Readonly<Record<string, readonly { firstReads: Readonly<Record<string, number>> }[]>>): Record<string, number[]> {
  const samples: Record<string, number[]> = {};
  for (const run of Object.values(results).flat()) {
    for (const [id, ms] of Object.entries(run.firstReads)) {
      if (Object.hasOwn(samples, id)) samples[id].push(ms);
      else samples[id] = [ms];
    }
  }
  return samples;
}

export function summarizeFirstReads(input: { firstReads: Readonly<Record<string, readonly number[]>> }) {
  const lanes = loaderLanes();
  const known = new Set(lanes.map(lane => lane.id));
  for (const id of Object.keys(input.firstReads)) {
    if (!known.has(id)) throw new Error(`read-lanes-first-read-unknown: ${id}`);
  }
  const firstReads: Record<string, [number, number]> = {};
  const failures: string[] = [];
  for (const lane of lanes) {
    const samples = input.firstReads[lane.id];
    if (samples === undefined || samples.length === 0) throw new Error(`read-lanes-first-read-missing: ${lane.id}`);
    const high = Math.max(...samples);
    firstReads[lane.id] = [Math.min(...samples), high];
    if (high > FIRST_READ_LIMIT_MS) failures.push(lane.id);
  }
  return { failures, firstReads, limits: G2_LIMITS };
}

const offset = z.int().nonnegative();
const PhaseSchema = z.enum(["entry", "shared-loaded", "model-load-start", "model-load-end", "compile-start", "compiled", "open-start", "opened", "module-load-start", "module-load-end"]);
const LaneMarkSchema = z.tuple([z.string(), PhaseSchema, z.number().nonnegative()]);
const HostLaneSchema = z.strictObject({ lane: z.enum(["navigation", "search", "model"]), marks: z.array(z.tuple([PhaseSchema, offset])), started: offset, ready: offset.optional(),
  exited: offset.optional(), frames: offset, firstFrame: offset.optional(), lastFrame: offset.optional() });
export const HostTimingSchema = z.strictObject({ shape: z.enum(["A", "B"]), host: offset, opened: offset.optional(), ready: offset.optional(),
  read: offset.optional(), closed: offset.optional(), readyCpuMs: offset.optional(), cpuMs: offset, lanes: z.array(HostLaneSchema) });
export const HOST_TIMINGS_FILE = "first-read-hosts";

function cpuSince(start: NodeJS.CpuUsage): number {
  const { user, system } = process.cpuUsage(start);
  return Math.round((user + system) / 1_000);
}

function observeLane(worker: Worker, at: () => number): z.infer<typeof HostLaneSchema> {
  const lane: z.infer<typeof HostLaneSchema> = { lane: HostLaneSchema.shape.lane.parse(worker.threadName?.replace("relay-dashboard-read-", "")), marks: [], started: at(), frames: 0 };
  worker.on("message", (message: unknown) => {
    const { kind } = z.looseObject({ kind: z.string() }).parse(message);
    if (kind === "ready") lane.ready = at();
    if (kind !== "model") return;
    lane.frames += 1;
    lane.firstFrame ??= at();
    lane.lastFrame = at();
  });
  worker.once("exit", () => { lane.exited = at(); });
  return lane;
}

function laneMarks(path: string, zero: number, lane: string): z.infer<typeof HostLaneSchema>["marks"] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").map(line => LaneMarkSchema.parse(JSON.parse(line)))
    .filter(([thread, , at]) => thread === `relay-dashboard-read-${lane}` && at >= zero)
    .map(([, phase, at]) => [phase, Math.round(at - zero)]);
}

function traceHost(shape: "A" | "B", host: number) {
  const zero = machineMonotonicMs(), cpu = process.cpuUsage();
  const at = () => Math.round(machineMonotonicMs() - zero);
  const timing: z.infer<typeof HostTimingSchema> = { shape, host, cpuMs: 0, lanes: [] };
  const onWorker = (worker: Worker) => { timing.lanes.push(observeLane(worker, at)); };
  process.on("worker", onWorker);
  return {
    mark(phase: "opened" | "ready" | "read" | "closed") {
      timing[phase] = at();
      if (phase === "ready") timing.readyCpuMs = cpuSince(cpu);
    },
    finish() {
      process.off("worker", onWorker);
      timing.cpuMs = cpuSince(cpu);
      const root = tmpdir();
      if (!/^seed-[a-zA-Z0-9]{6}$/u.test(basename(root))) return;
      for (const lane of timing.lanes) lane.marks = laneMarks(join(root, "first-read-lanes"), zero, lane.lane);
      appendFileSync(join(root, HOST_TIMINGS_FILE), `${JSON.stringify(HostTimingSchema.parse(timing))}\n`, { mode: 0o600 });
    },
  };
}

export async function measureLaneFirstReads(input: { openHost: () => ReadHost; shape: "A" | "B"; history: RunHistory }): Promise<Record<string, number>> {
  const group = firstReadGroup(input.shape);
  const probes = (await measuredProbes()).filter(probe => probe.group === group);
  const expected = loaderLanes().filter(lane => lane.group === group).map(lane => lane.id);
  if (probes.map(probe => probe.id).join("\n") !== expected.join("\n")) throw new Error("read-lanes-first-read-catalog");
  const run = input.history.authority.runs.listPage({ offset: 0, limit: 1 })[0];
  if (run === undefined) throw new Error("read-lanes-first-read-run-required");
  const { searchPartitionDay } = await import("../../src/models/dashboard/search-calendar.js");
  const ctx = { runId: run.envelope.runId, day: searchPartitionDay(new Date(systemClock.nowMs())), signingKey: "ab".repeat(32) };
  const reads: Record<string, number> = {};
  for (const [host, probe] of probes.entries()) {
    const trace = traceHost(input.shape, host);
    const lanes = input.openHost();
    trace.mark("opened");
    try {
      await lanes.ready;
      trace.mark("ready");
      const started = performance.now();
      await probe.read(lanes, ctx);
      reads[probe.id] = performance.now() - started;
      trace.mark("read");
    } finally {
      await lanes.close();
      trace.mark("closed");
      trace.finish();
    }
  }
  return reads;
}

function moduleUrl(specifier: string, extension: ".js" | ".ts"): string {
  return new URL(specifier.replace(/\.js$/u, extension), ENTRY_URL).href;
}

function readOptions(facts: unknown): { processFacts?: { revision: number; facts: unknown } } {
  return facts === undefined ? {} : { processFacts: { revision: 1, facts } };
}

function bindRow<Args>(row: { id: string; group: LaneGroup; name: LaneName }, definition: LaneReadDefinition<Args, unknown>): Probe {
  const facts = factsFor(row.name);
  return { id: row.id, group: row.group, read: (lanes, ctx) => lanes.read(definition, definition.args.parse(argsFor(row.name, ctx)), readOptions(facts?.(ctx))).then(() => undefined) };
}

let loading: Promise<readonly Probe[]> | undefined;
function measuredProbes(): Promise<readonly Probe[]> {
  loading ??= loadMeasuredProbes();
  return loading;
}

async function loadMeasuredProbes(): Promise<readonly Probe[]> {
  const [activity, queue, detail, calendar, patterns, host] = await Promise.all([
    import("../../src/backend/app/composition/dashboard/activity.js"),
    import("../../src/backend/app/composition/dashboard/queue.js"),
    import("../../src/backend/app/composition/dashboard/run-detail.js"),
    import("../../src/backend/runs/queries/calendar.js"),
    import("../../src/backend/app/composition/dashboard/assistant-failure-patterns.js"),
    import("../../src/backend/storage/sqlite/dashboard-read-host.js"),
  ]);
  const extension = activity.activityLaneRead.module.endsWith(".ts") ? ".ts" : ".js";
  if (moduleUrl("./activity.js", extension) !== activity.activityLaneRead.module) throw new Error("read-lanes-first-read-module-url");
  const stub = (id: string, name: string, group: LaneGroup, priority: "interactive" | "background") => host.defineLaneRead(moduleUrl(id, extension), name, {
    lane: group, priority, args: z.unknown(), run: () => { throw new Error("read-lanes-first-read-parent"); },
  });
  return FIRST_READ_CATALOG.map(row => {
    switch (row.name) {
      case "authority-meta": return bindRow(row, stub(row.id, row.name, row.group, "interactive"));
      case "activity": return bindRow(row, activity.activityLaneRead);
      case "dashboard-queue-day": return bindRow(row, queue.queueDayRead);
      case "run-detail": return bindRow(row, detail.runDetailLane);
      case "settings-store-part": return bindRow(row, stub(row.id, row.name, row.group, "interactive"));
      case "calendar": return bindRow(row, calendar.calendarLaneRead);
      case "assistant-failure-patterns": return bindRow(row, patterns.failurePatternLane);
      case "search-page": return bindRow(row, stub(row.id, row.name, row.group, "interactive"));
    }
  });
}

function factsFor(name: LaneName): ((ctx: Ctx) => unknown) | undefined {
  if (name === "dashboard-queue-day") return () => ({ workers: [], startupPending: [] });
  if (name === "run-detail") return () => ({ operatorName: "", workers: [] });
  return undefined;
}

function argsFor(name: LaneName, ctx: Ctx): unknown {
  switch (name) {
    case "authority-meta": return {};
    case "activity": return { signingKey: ctx.signingKey, request: { kind: "report", from: ctx.day, to: ctx.day } };
    case "dashboard-queue-day": return { day: ctx.day };
    case "run-detail": return { kind: "panel", runId: ctx.runId, captures: { state: "absent", reason: "bench" } };
    case "settings-store-part": return { hostFacts: { primaryDisplay: null } };
    case "calendar": return { month: ctx.day.slice(0, 7), day: ctx.day };
    case "assistant-failure-patterns": return { workflow: null, range: 7 };
    case "search-page": return { signingKey: ctx.signingKey, query: { q: "" } };
  }
}
