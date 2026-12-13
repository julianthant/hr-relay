import { z } from "zod";
import { runBench, trials } from "./bench-result.js";
import type { CheckpointLaunch } from "./dashboard-checkpoint-report.js";
import { CHECKPOINT_SCREENS } from "./dashboard-checkpoint-screens.js";

export function checkScreenTrials(launches: readonly CheckpointLaunch[], runs: number, warmReads: number) {
  runBench("dashboard", { backendReadyMs: trials(runs), finisherMs: trials(runs) }, {
    backendReadyMs: launches.map(row => row.backendReadyMs), finisherMs: launches.map(row => row.finisherMs),
  });
  for (const [index, launch] of launches.entries()) {
    for (const screen of CHECKPOINT_SCREENS) {
      const reads = launch.reads.filter(row => row.screen === screen);
      runBench(`${screen} trial ${String(index + 1)}`, { first: trials(1), warm: trials(warmReads + Number(screen === "Queue")) }, {
        first: reads.filter(row => row.read === "first").map(row => row.ms),
        warm: reads.filter(row => row.read === "warm").map(row => row.ms),
      });
    }
  }
}

const span = z.strictObject({ start: z.number(), end: z.number() });
const snapshot = span.extend({ firstFrameMs: z.number().nonnegative() });
const click = span.extend({ driverObservedAt: z.number() });
const contention = z.strictObject({ click, search: span, calendar: span, settings: span, sse: snapshot });

export function checkContention(runs: readonly { baseline: unknown; uncontendedSse: unknown; contention: unknown }[], count: number, samples: number) {
  const trial = z.strictObject({
    baseline: z.array(click).length(samples), uncontendedSse: z.array(snapshot).length(samples), contention: z.array(contention).length(samples),
  });
  runBench("G4", { runs: z.array(trial).length(count) }, { runs: runs.map(({ baseline, uncontendedSse, contention }) => ({ baseline, uncontendedSse, contention })) });
}
