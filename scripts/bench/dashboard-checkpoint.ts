import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { DISPOSABLE_PROFILE_WORKSPACE_ENV, RUNTIME_PROFILE_ENV } from "../../src/models/config/secrets.js";
import { CHECKPOINT_OPTIONS, checkpointCounts, checkpointMode } from "./dashboard-checkpoint-options.js";

const usage = `npm run web:build
node --import tsx scripts/bench/dashboard-checkpoint.ts <development|staging> [--runs 5] [--warm 3] [--output <private-directory>] [--tsx]
node --import tsx scripts/bench/dashboard-checkpoint.ts --seeded [--seed-runs 913] [--seed-paused 20] [--runs 5] [--warm 3] [--output <private-directory>] [--tsx]
node --import tsx scripts/bench/dashboard-checkpoint.ts --seeded --base <40-character sha> --head <40-character sha> [--seed-runs 913] [--seed-paused 20] [--runs 5] [--warm 3]
Builds the backend bundle and serves it with plain node, as dashboard:prod does; --tsx runs the backend from source
through tsx instead, and its figures are not comparable with bundle figures.
Profiles every dashboard screen on one private clone of the stopped copy, or with --seeded on a disposable seeded
Development store: one first-use launch, --runs timed restarts, one relaunch and one profiled restart. Each quit hands
its backup to the detached finisher, as the installed app does, every launch starts after the previous finisher has exited, and every launch and finisher share one lifetime lock port.
Prints the checkpoint table and writes the report, the backend, read-lane and finisher CPU profiles, the backend heap
profiles and one browser trace per screen to the output directory.
With --base and --head, builds each commit in its own temporary worktree, seeds one store per commit at the same size,
interleaves --runs pairs of timed launches and prints one before/after table.`;

const { positionals, values } = parseArgs({ allowPositionals: true, options: CHECKPOINT_OPTIONS });
if (values.help === true) process.stdout.write(`${usage}\n`);
else {
  const mode = checkpointMode(positionals, values), { runs, warmReads } = checkpointCounts(values);
  const shape = values.tsx === true ? "tsx" : "bundle";
  const output = values.output ?? mkdtempSync(join(realpathSync(tmpdir()), "relay-checkpoint-report-"));
  process.env[RUNTIME_PROFILE_ENV] = mode.kind === "copy" ? mode.profile : "development";
  if (mode.kind !== "copy") delete process.env[DISPOSABLE_PROFILE_WORKSPACE_ENV];
  const stop = new AbortController();
  const interrupt = () => { stop.abort(new Error("checkpoint-interrupted")); };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    const { runCheckpointCommand } = await import("./dashboard-checkpoint-run.js");
    await runCheckpointCommand(mode, { shape, runs, warmReads, output, signal: stop.signal });
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}
