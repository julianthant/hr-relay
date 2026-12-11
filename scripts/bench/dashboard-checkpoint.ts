import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { RUNTIME_PROFILE_ENV } from "../../src/models/config/secrets.js";
import { comparisonTable, hostLoadLine } from "./dashboard-checkpoint-compare.js";
import { heapProfileFile } from "./dashboard-checkpoint-heap.js";
import { checkpointServe, freeLockPort, trackLoad, walkLaunch, type LaunchInput } from "./dashboard-checkpoint-launch.js";
import { CHECKPOINT_OPTIONS, checkpointCounts, checkpointDataMode, checkpointMode, type CheckpointMode } from "./dashboard-checkpoint-options.js";
import { checkpointLaunchKinds, launchInOrder } from "./dashboard-checkpoint-order.js";
import { runCheckpointPairs } from "./dashboard-checkpoint-pairs.js";
import {
  backendAttribution, checkpointMeasures, checkpointTable, heapAttribution, heapBreakdownList, inclusiveList, laneAttribution, parseCpuProfile, parseTraceProfile, summarizeMeasure, topInclusive,
  type CheckpointLaunch,
} from "./dashboard-checkpoint-report.js";
import { CHECKPOINT_SCREENS, checkpointTraceFile, NOT_SEEDED_NOTE, RUN_DETAIL_READY, SEEDED_SKIPPED_SCREENS } from "./dashboard-checkpoint-screens.js";
import { CHECKPOINT_LANE_PROFILE, CHECKPOINT_PROFILE_FILE } from "./dashboard-checkpoint-serve.js";
import { withCheckpointStore } from "./dashboard-checkpoint-store.js";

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

type BackendShape = "bundle" | "tsx";

function launchAll(base: Omit<LaunchInput, "kind">, runs: number): Promise<CheckpointLaunch[]> {
  return launchInOrder(checkpointLaunchKinds(runs), kind => walkLaunch({ ...base, kind }));
}

const unseeded = (mode: CheckpointMode) => mode.kind === "copy" ? undefined : { screens: SEEDED_SKIPPED_SCREENS, note: NOT_SEEDED_NOTE };
const runDetailReady = (mode: CheckpointMode) => RUN_DETAIL_READY[mode.kind === "copy" ? "copy" : "seeded"].endpoint;
const runDetailLine = (mode: CheckpointMode) => `Run Detail with Logs reads end at the ${runDetailReady(mode)}; figures with a different endpoint are not comparable.`;
const failedMeasure = (measure: ReturnType<typeof summarizeMeasure>) => measure.runs === 0 && measure.note === undefined;

function attribution(profiled: CheckpointLaunch, output: string, skipped: readonly string[]): string {
  const checkout = process.cwd();
  const read = (file: string) => parseCpuProfile(JSON.parse(readFileSync(join(output, file), "utf8")));
  const backendProfile = read(CHECKPOINT_PROFILE_FILE);
  const backend = backendAttribution(profiled, backendProfile, checkout);
  const lanes = readdirSync(output).filter(file => CHECKPOINT_LANE_PROFILE.test(file)).sort().map(file => laneAttribution(profiled,
    { name: file.replace(/\.cpuprofile$/u, "").replace(/^lane-/u, ""), profile: read(file) }, { backendStartUs: backendProfile.startUs, checkout }));
  const browser = CHECKPOINT_SCREENS.filter(screen => !skipped.includes(screen)).map(screen => {
    const trace = z.object({ traceEvents: z.array(z.unknown()) }).parse(JSON.parse(readFileSync(join(output, checkpointTraceFile(screen)), "utf8")));
    return inclusiveList(`${screen} first read: browser main thread`, topInclusive(parseTraceProfile(trace.traceEvents), { checkout }));
  });
  return [backend, ...lanes, ...browser, heapSection(profiled, output)].join("\n\n");
}

function heapSection(profiled: CheckpointLaunch, output: string): string {
  const moments = ["ready", "peak", "quit"];
  const profiles = readdirSync(output).flatMap(name => {
    const file = heapProfileFile(name);
    if (file === undefined) return [];
    const profile: unknown = JSON.parse(readFileSync(join(output, name), "utf8"));
    return [{ ...file, profile }];
  }).sort((a, b) => moments.indexOf(a.moment) - moments.indexOf(b.moment) || a.thread.localeCompare(b.thread));
  if (!profiles.some(entry => entry.moment === "ready" && entry.thread === "main")) throw new Error("checkpoint-heap-profile-missing");
  return [heapBreakdownList("Backend memory at ready, profiled launch", profiled.probe.heapReady),
    heapBreakdownList("Backend memory at peak RSS, profiled launch", profiled.probe.heapPeak),
    heapAttribution(profiles, process.cwd())].join("\n\n");
}

type RunOptions = { shape: BackendShape; runs: number; warmReads: number; output: string; signal: AbortSignal };

async function runCheckpoint(mode: Exclude<CheckpointMode, { kind: "compare" }>, options: RunOptions) {
  const serve = await checkpointServe(options.shape);
  const stopLoad = trackLoad();
  try {
    const launches = await withCheckpointStore(mode, async store => launchAll({ serve, ...store, warmReads: options.warmReads, output: options.output,
      signal: options.signal, lockPort: await freeLockPort() }, options.runs));
    const measures = checkpointMeasures(launches.filter(launch => launch.kind === "timed"), CHECKPOINT_SCREENS, unseeded(mode)).map(summarizeMeasure);
    const [firstUse, relaunch, profiled] = (["first-use", "relaunch", "profiled"] as const).map(kind => launches.find(launch => launch.kind === kind));
    if (firstUse === undefined || relaunch === undefined || profiled === undefined) throw new Error("checkpoint-launch-missing");
    return { launches, measures, firstUseReadyMs: firstUse.backendReadyMs, relaunchReadyMs: relaunch.backendReadyMs, profiled, load: stopLoad() };
  } finally { stopLoad(); }
}

const backendLabel = (shape: BackendShape) => shape === "bundle" ? "bundle" : "from source through tsx";
const writePrivate = (path: string, text: string) => { writeFileSync(path, text, { mode: 0o600, flag: "wx" }); };

async function reportCheckpoint(mode: Exclude<CheckpointMode, { kind: "compare" }>, options: RunOptions): Promise<void> {
  const { shape, runs, warmReads, output } = options;
  const result = await runCheckpoint(mode, options);
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(), dataMode = checkpointDataMode(mode);
  const table = [`Dashboard checkpoint on ${commit}, ${dataMode}, backend ${backendLabel(shape)}, Node ${process.version}, ${String(runs)} timed launches, ${String(warmReads)} warm passes each.`,
    hostLoadLine(result.load), runDetailLine(mode),
    `First use after the ${mode.kind === "copy" ? "clone" : "seeding"} reached backend ready in ${result.firstUseReadyMs.toFixed(0)} ms (one sample, outside the table).`,
    `A relaunch started once the last timed quit's finisher had exited and released the lifetime lock reached backend ready in ${result.relaunchReadyMs.toFixed(0)} ms (one sample, outside the table).`,
    "", checkpointTable(result.measures)].join("\n");
  writePrivate(join(output, "report.json"), `${JSON.stringify({ commit, dataMode, runDetailReady: runDetailReady(mode), ...(mode.kind === "copy" ? { profile: mode.profile } : { seeded: mode.size }),
    backend: shape, node: process.version, ...result, profiled: undefined }, null, 2)}\n`);
  const summary = `${table}\n\n${attribution(result.profiled, output, unseeded(mode)?.screens ?? [])}`;
  writePrivate(join(output, "checkpoint.md"), `${summary}\n`);
  process.stdout.write(`${summary}\n`);
  process.stderr.write(`Checkpoint report, CPU profile, heap profiles and traces written to ${output}\n`);
  if (result.measures.some(failedMeasure)) process.exitCode = 1;
}

async function reportComparison(mode: Extract<CheckpointMode, { kind: "compare" }>, options: RunOptions): Promise<void> {
  const { shape, runs, warmReads, output } = options;
  const result = await runCheckpointPairs({ ...mode, shape, pairs: runs, warmReads, output, signal: options.signal });
  const summarize = (launches: readonly CheckpointLaunch[]) => checkpointMeasures(launches, CHECKPOINT_SCREENS, unseeded(mode)).map(summarizeMeasure);
  const base = summarize(result.base), head = summarize(result.head), dataMode = checkpointDataMode(mode);
  const table = [`Dashboard checkpoint comparison, base ${mode.base} and head ${mode.head}, ${dataMode} for each, backend ${backendLabel(shape)}, Node ${process.version}, ${String(runs)} interleaved pairs of timed launches, ${String(warmReads)} warm passes each.`,
    hostLoadLine(result.load), runDetailLine(mode), "", comparisonTable(base, head)].join("\n");
  writePrivate(join(output, "report.json"), `${JSON.stringify({ dataMode, runDetailReady: runDetailReady(mode), seeded: mode.size, base: { commit: mode.base, measures: base, launches: result.base },
    head: { commit: mode.head, measures: head, launches: result.head }, backend: shape, node: process.version, load: result.load }, null, 2)}\n`);
  writePrivate(join(output, "checkpoint.md"), `${table}\n`);
  process.stdout.write(`${table}\n`);
  process.stderr.write(`Checkpoint comparison report written to ${output}\n`);
  if ([...base, ...head].some(failedMeasure)) process.exitCode = 1;
}

const { positionals, values } = parseArgs({ allowPositionals: true, options: CHECKPOINT_OPTIONS });
if (values.help === true) process.stdout.write(`${usage}\n`);
else {
  const mode = checkpointMode(positionals, values), { runs, warmReads } = checkpointCounts(values);
  const shape: BackendShape = values.tsx === true ? "tsx" : "bundle";
  const output = values.output ?? mkdtempSync(join(realpathSync(tmpdir()), "relay-checkpoint-report-"));
  process.env[RUNTIME_PROFILE_ENV] = mode.kind === "copy" ? mode.profile : "development";
  const stop = new AbortController();
  const interrupt = () => { stop.abort(new Error("checkpoint-interrupted")); };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    const options = { shape, runs, warmReads, output, signal: stop.signal };
    await (mode.kind === "compare" ? reportComparison(mode, options) : reportCheckpoint(mode, options));
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}
