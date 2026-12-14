import { runBench, trials } from "./bench-result.js";
import { readFileSync } from "node:fs";
import { z } from "zod";
import type { DashboardReadLanes, LaneReadDefinition } from "../../src/backend/storage/sqlite/dashboard-read-host.js";
import { systemClock } from "../../src/rules/time/clock.js";

export const READY_LIMIT_MS = 5_000;
export const ADDED_RSS_LIMIT_BYTES = 350 * 1024 * 1024;
const FIRST_READ_LIMIT_MS = 1_000;

const ENTRY_URL = new URL("../../src/backend/app/composition/dashboard/read-lane-entry.ts", import.meta.url);
export const G2_LIMITS = { readyMs: READY_LIMIT_MS, addedRssMiB: ADDED_RSS_LIMIT_BYTES / 1024 / 1024, firstReadMs: FIRST_READ_LIMIT_MS };

const FIRST_READ_CATALOG = [
  { id: "../../../runs/queries/bootstrap.js", group: "navigation", name: "authority-meta" },
  { id: "./activity.js", group: "navigation", name: "activity" },
  { id: "./notification-sources.js", group: "navigation", name: "notification-source-scan" },
  { id: "./notification-wiring.js", group: "navigation", name: "notifications" },
  { id: "./queue.js", group: "navigation", name: "assistant-session" },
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
type Ctx = { runId: string; day: string; signingKey: string; actor: string };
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

export async function measureLaneFirstReads(input: { openHost: () => ReadHost; shape: "A" | "B"; history: RunHistory }): Promise<Record<string, number>> {
  const group = firstReadGroup(input.shape);
  const probes = (await measuredProbes()).filter(probe => probe.group === group);
  const expected = loaderLanes().filter(lane => lane.group === group).map(lane => lane.id);
  if (probes.map(probe => probe.id).join("\n") !== expected.join("\n")) throw new Error("read-lanes-first-read-catalog");
  const run = input.history.authority.runs.listPage({ offset: 0, limit: 1 })[0];
  if (run === undefined) throw new Error("read-lanes-first-read-run-required");
  const { searchPartitionDay } = await import("../../src/models/dashboard/search-calendar.js");
  const { LOCAL_OPERATOR_ACTOR_ID } = await import("../../src/rules/identity/ids.js");
  const ctx = { runId: run.envelope.runId, day: searchPartitionDay(new Date(systemClock.nowMs())), signingKey: "ab".repeat(32), actor: LOCAL_OPERATOR_ACTOR_ID };
  const reads: Record<string, number> = {};
  for (const probe of probes) {
    const lanes = input.openHost();
    try {
      await lanes.ready;
      const started = performance.now();
      await probe.read(lanes, ctx);
      reads[probe.id] = performance.now() - started;
    } finally { await lanes.close(); }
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
  const [activity, sources, queue, detail, calendar, patterns, host] = await Promise.all([
    import("../../src/backend/app/composition/dashboard/activity.js"),
    import("../../src/backend/app/composition/dashboard/notification-sources.js"),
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
      case "notification-source-scan": return bindRow(row, sources.notificationSourceScan);
      case "notifications": return bindRow(row, stub(row.id, row.name, row.group, "interactive"));
      case "assistant-session": return bindRow(row, queue.assistantSessionRead);
      case "run-detail": return bindRow(row, detail.runDetailLane);
      case "settings-store-part": return bindRow(row, stub(row.id, row.name, row.group, "interactive"));
      case "calendar": return bindRow(row, calendar.calendarLaneRead);
      case "assistant-failure-patterns": return bindRow(row, patterns.failurePatternLane);
      case "search-page": return bindRow(row, stub(row.id, row.name, row.group, "interactive"));
    }
  });
}

function factsFor(name: LaneName): ((ctx: Ctx) => unknown) | undefined {
  if (name === "assistant-session") return () => ({ workers: [], startupPending: [] });
  if (name === "run-detail") return () => ({ operatorName: "", workers: [] });
  return undefined;
}

function argsFor(name: LaneName, ctx: Ctx): unknown {
  switch (name) {
    case "authority-meta": return {};
    case "activity": return { signingKey: ctx.signingKey, request: { kind: "report", from: ctx.day, to: ctx.day } };
    case "notification-source-scan": return {};
    case "notifications": return { kind: "list", actor: ctx.actor };
    case "assistant-session": return { kind: "session", runId: ctx.runId, label: "Run", meta: "Queue" };
    case "run-detail": return { kind: "panel", runId: ctx.runId, captures: { state: "absent", reason: "bench" } };
    case "settings-store-part": return { hostFacts: { primaryDisplay: null } };
    case "calendar": return { month: ctx.day.slice(0, 7), day: ctx.day };
    case "assistant-failure-patterns": return { workflow: null, range: 7 };
    case "search-page": return { signingKey: ctx.signingKey, query: { q: "" } };
  }
}
