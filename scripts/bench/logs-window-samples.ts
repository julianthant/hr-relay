import { runBench } from "./bench-result.js";
import { z } from "zod";

export type LogWindowTrial =
  | { state: "measured"; openMs: number; searchMs: number; matches: number; load: number }
  | { state: "error"; phase: "setup" | "measurement" | "teardown"; error: string; load: number };

export function percentiles(values: readonly number[]) {
  const ordered = [...values].sort((a, b) => a - b);
  const at = (p: number) => ordered[Math.ceil(p * ordered.length) - 1];
  return { p50: at(0.5), p95: at(0.95), range: [ordered[0], ordered.at(-1)] };
}

export function summarizeLogWindow(sha: string, trials: readonly LogWindowTrial[], repetitions: number) {
  const hits = trials.filter(trial => trial.state === "measured");
  const sample = z.strictObject({ state: z.literal("measured"), openMs: z.number(), searchMs: z.number(), matches: z.int(), load: z.number() });
  if (hits.length === trials.length) runBench("logs window", { trials: z.array(sample).length(repetitions) }, { trials });
  const attempted = trials.filter(trial => trial.state === "measured" || trial.phase === "measurement").length;
  return { sha, trials, attempted, failures: trials.length - hits.length, unrun: repetitions - attempted, ...(hits.length === 0 ? {} : {
    openMs: percentiles(hits.map(hit => hit.openMs)), searchMs: percentiles(hits.map(hit => hit.searchMs)),
  }) };
}
