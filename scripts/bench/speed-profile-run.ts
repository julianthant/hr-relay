import { z } from "zod";
import { runBench, trials } from "./bench-result.js";
import { checkScreenTrials } from "./bench-trials.js";
import { createLedger } from "./dashboard-checkpoint-captures.js";
import { checkpointServe, freeLockPort, trackLoad, walkLaunch, type LaunchInput, type ServeEntry } from "./dashboard-checkpoint-launch.js";
import { checkpointMeasures, type CheckpointLaunch } from "./dashboard-checkpoint-report.js";
import { CHECKPOINT_SCREENS } from "./dashboard-checkpoint-screens.js";
import { withCheckpointStore, type CheckpointStore } from "./dashboard-checkpoint-store.js";
import { speedPatch } from "./speed-profile-probes.js";
import { speedRow, type Metric, type SpeedOptions } from "./speed-profile-report.js";
import { SpeedSession, type Samples } from "./speed-profile-session.js";
import { logTarget, observeUpgrade, settingsSamples, withLogStore, type Stage } from "./speed-profile-store.js";

const checkpointNames = {
  "backend-ready": "Launch to backend ready", "backend-stall": "Longest backend stall, ready to quit",
  "browser-stall": "Longest browser long task", "rss-ready": "Backend RSS at ready",
  "rss-added": "Backend RSS added, ready to quit (peak)", quit: "Quit time",
} as const;

function reportRows(metrics: Metric[], launches: CheckpointLaunch[], samples: Samples, noPendingUpgrade: boolean) {
  const measures = new Map(checkpointMeasures(launches, CHECKPOINT_SCREENS).map(row => [row.name, row.samples]));
  const values = (name: string) => {
    const result = measures.get(name);
    if (result === undefined) throw new Error(`speed-profile-checkpoint-measure-missing: ${name}`);
    return result;
  };
  for (const [metric, name] of Object.entries(checkpointNames)) Reflect.set(samples, metric, values(name));

  samples.click = launches.flatMap(launch => launch.reads.filter(read => read.screen === "Assistant" && read.read === "warm").map(read => read.ms));
  return metrics.flatMap(metric => {
    if (metric === "first-read" || metric === "warm-read") return CHECKPOINT_SCREENS.map(screen =>
      speedRow(metric, values(`${screen} ${metric.replace("-", " ")}`), screen));
    if (metric !== "upgrade-admission" || !noPendingUpgrade) {
      const variable = metric === "upgrade-admission" || metric === "authority-open" || metric === "list-turn";
      const count = metric === "settings-build" ? 20 : metric.startsWith("idle-") ? 1 : metric === "click" ? launches.length * 3 : launches.length;
      runBench(metric, { samples: variable ? z.array(z.number()).min(1) : trials(count) }, { samples: samples[metric] });
    }
    return [speedRow(metric, samples[metric], undefined, noPendingUpgrade)];
  });
}

type Plan = { options: SpeedOptions; runs: number; signal: AbortSignal; samples: Samples };

function needsLogPush(options: SpeedOptions) {
  return options.metrics.includes("log-delivery") || options.metrics.includes("log-publication");
}

async function launchesFor(store: CheckpointStore, plan: Plan) {
  const { options } = plan;
  if (options.packaged) {
    const { withSpeedPackage } = await import("./speed-profile-package.js");
    return withSpeedPackage((entry, retain) => runSeries({ ...store, retainClone() {
      retain();
      store.retainClone();
    } },
      plan, { entry, execArgv: [], packaged: true }));
  }
  return runSeries(store, plan, await checkpointServe("bundle", "private", process.pid, speedPatch));
}

async function runSeries(store: CheckpointStore, plan: Plan, serve: ServeEntry) {
  const { options, runs, signal, samples } = plan;
  const wants = (key: Metric) => options.metrics.includes(key);
  const base = { ...store, captures: createLedger(), serve, signal, lockPort: await freeLockPort(), warmReads: 3, output: store.workspace };
  const launch = async (input: LaunchInput) => (await walkLaunch(input)).finish();
  const idle = wants("idle-cpu") || wants("idle-stall");
  const first: Samples = {};
  const warmup = new SpeedSession(first, { idle, day: false, entry: false });
  let previous = await launch({ ...base, kind: "first-use", speed: warmup });
  if (idle) {
    samples["idle-cpu"] = first["idle-cpu"];
    samples["idle-stall"] = first["idle-stall"];
  }
  const launches: CheckpointLaunch[] = [];
  for (let index = 0; index < runs; index++) {
    const speed = new SpeedSession(samples, { metrics: options.metrics, idle: false, day: wants("day-snapshot"), entry: wants("entry-evaluation") });
    const next = await launch({ ...base, kind: "timed", speed });
    (samples.restart ??= []).push(next.probe.readyEpochMs - previous.probe.quitEpochMs);
    launches.push(next);
    previous = next;
  }
  checkScreenTrials(launches, runs, 3);
  if (needsLogPush(options)) {
    for (let index = 0; index < runs; index++) {
      signal.throwIfAborted();
      await withLogStore(options.mode, async isolated => {
        signal.throwIfAborted();
        const run = await logTarget(isolated);
        const log: Samples = {};
        const speed = new SpeedSession(log, { idle: false, day: false, entry: false, run });
        await launch({ ...base, ...isolated, output: isolated.workspace, kind: "timed", speed,
          retainClone() {
            isolated.retainClone();
            store.retainClone();
          } });
        for (const key of ["log-delivery", "log-publication"] as const) {
          const value = log[key]?.[0];
          if (value === undefined) throw new Error("speed-profile-log-receipt-missing");
          (samples[key] ??= []).push(value);
        }
      });
    }
  }
  return launches;
}

export async function measureSpeed(options: SpeedOptions, signal: AbortSignal, runs = 5) {
  const samples: Samples = {}, stages: Stage[] = [];
  let noPendingUpgrade = options.mode.kind === "seeded";
  const observe = options.metrics.includes("upgrade-admission") ? observeUpgrade((measured, pending) => {
    stages.push(...measured);
    noPendingUpgrade = !pending;
  }) : undefined;
  const stop = trackLoad();
  try {
    const launches = await withCheckpointStore(options.mode, async store => {
      signal.throwIfAborted();
      const needsDashboard = options.metrics.some(key => key !== "upgrade-admission" && key !== "settings-build");
      const measured = needsDashboard ? await launchesFor({ ...store, targets: await store.targets() }, { options, runs, signal, samples }) : [];
      signal.throwIfAborted();
      if (options.metrics.includes("settings-build")) samples["settings-build"] = settingsSamples(store);
      return measured;
    }, observe, needsLogPush(options));
    samples["upgrade-admission"] = stages.filter(stage => stage.name === "admission").map(stage => stage.ms);
    return { rows: reportRows(options.metrics, launches, samples, noPendingUpgrade), stages, load: stop() };
  } catch (error) {
    stop();
    throw error;
  }
}
