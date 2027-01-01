import { parseArgs } from "node:util";
import { z } from "zod";
import { hostLoadLine, type HostLoad } from "./dashboard-checkpoint-compare.js";
import { checkpointDataMode, checkpointMode } from "./dashboard-checkpoint-options.js";
import { percentiles } from "./logs-window-samples.js";
import { SEEDED_OPTIONS } from "./seeded-store-options.js";

function target(source: string, limit: number, statistic: "max" | "p95" | "mean" = "max", strict = false) {
  return { source, limit, statistic, strict };
}

export const speedTargets = {
  "app-ready": target("#2533", 3000, "max", true),
  "backend-ready": target("checkpoint", 1000, "p95"),
  "warm-start": target("#2781", 3000, "max", true),
  restart: target("#2781", 3000, "max", true),
  "upgrade-admission": target("#2782", 5000, "max", true),
  click: target("#2533", 100, "p95"),
  "first-read": target("checkpoint, Queue #2697", 1000, "p95"),
  "warm-read": target("checkpoint", 150, "p95"),
  "day-snapshot": target("#2696 #2760", 300, "p95"),
  "entry-evaluation": target("#2697", 50, "max", true),
  "authority-open": target("#2701", 50, "max", true),
  "list-turn": target("#2737", 50, "max", true),
  "settings-build": target("G6", 5),
  "backend-stall": target("#2533 checkpoint", 50),
  "browser-stall": target("#2533 checkpoint", 50),
  "idle-stall": target("#2533", 20),
  "idle-cpu": target("#2759", 2, "mean", true),
  "rss-ready": target("#2692 checkpoint", 700, "p95"),
  "rss-added": target("#2692 checkpoint", 600, "p95"),
  "log-delivery": target("G4", 500),
  "log-publication": target("G4", 20),
  quit: target("checkpoint", 10_000, "p95"),
};

export type Metric = keyof typeof speedTargets;
const MetricSchema = z.enum(Object.keys(speedTargets).filter((key): key is Metric => Object.hasOwn(speedTargets, key)));

export function requireOperatorTerminal(platform: NodeJS.Platform, ci: string | undefined, interactive: boolean | undefined) {
  if (platform !== "darwin") throw new Error("speed-profile-macos-required");
  if (ci !== undefined || !interactive) throw new Error("speed-profile-operator-required");
}

export function speedOptions(args: string[]) {
  const { values } = parseArgs({ args, options: { ...SEEDED_OPTIONS, packaged: { type: "boolean" }, only: { type: "string", multiple: true } } });
  const mode = checkpointMode(["development"], values);
  if (mode.kind === "compare") throw new Error("speed-profile-comparison-refused");
  const packaged = values.packaged === true;
  const defaults = MetricSchema.options.filter(key => packaged || key !== "app-ready");
  const metrics = [...new Set(values.only?.map(value => MetricSchema.parse(value)) ?? defaults)];
  if (!packaged && metrics.includes("app-ready")) throw new Error("speed-profile-app-ready-requires-packaged");
  return { mode, packaged, metrics };
}

export type SpeedOptions = ReturnType<typeof speedOptions>;

function speedUnit(metric: Metric) {
  if (metric.startsWith("rss-")) return "MiB";
  return metric === "idle-cpu" ? "%" : "ms";
}

export function speedRow(metric: Metric, values: readonly number[] | undefined, screen?: string, noPendingUpgrade?: boolean) {
  const { source, limit, statistic, strict } = speedTargets[metric];
  const target = `${statistic} ${strict ? "<" : "≤"} ${String(limit)} ${speedUnit(metric)}`;
  const row = { metric, screen, source, target };
  if (values === undefined || values.length === 0) {
    const unavailable = metric === "upgrade-admission" && noPendingUpgrade;
    return { ...row, p50: undefined, p95: undefined, observed: undefined, samples: 0,
      verdict: unavailable ? "unmeasured (no pending upgrade)" : "FAIL" };
  }
  const { p50, p95, range } = percentiles(values);
  const observed = statistic === "p95" ? p95 : statistic === "max" ? range[1] : values.reduce((sum, value) => sum + value, 0) / values.length;
  const valid = values.every(value => Number.isFinite(value) && value >= 0 && (metric !== "settings-build" || value > 0));
  const pass = valid && observed !== undefined && (strict ? observed < limit : observed <= limit);
  return { ...row, p50, p95, observed, samples: values.length, verdict: pass ? "PASS" : "FAIL" };
}

export function speedReport({ commit, mode, load, rows }: { commit: string; mode: SpeedOptions["mode"]; load: HostLoad; rows: ReturnType<typeof speedRow>[] }) {
  const cell = (value: number | undefined) => value?.toFixed(2) ?? "—";
  return [`Dashboard speed at ${commit}, ${checkpointDataMode(mode)}`, hostLoadLine(load), "| Metric | Target | p50 | p95 | Samples | Verdict | Observed |",
    "| --- | --- | ---: | ---: | ---: | --- | ---: |", ...rows.map(row =>
      `| ${row.metric}${row.screen === undefined ? "" : " " + row.screen} | ${row.target} | ${cell(row.p50)} | ${cell(row.p95)} | ${String(row.samples)} | ${row.verdict} | ${cell(row.observed)} |`)].join("\n");
}
