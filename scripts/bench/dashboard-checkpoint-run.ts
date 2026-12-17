import { z } from "zod";
import { BenchResultError, measurement, runBench } from "./bench-result.js";
import { checkScreenTrials } from "./bench-trials.js";
import { benchGit } from "./profile-launch.js";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLedger, isArtifact, readArtifact, requireCaptures, type Capture, type Ledger } from "./dashboard-checkpoint-captures.js";
import { comparisonTable, hostLoadLine } from "./dashboard-checkpoint-compare.js";
import { heapAttemptList, HeapAttemptsSchema, heapAttribution, heapBreakdownList, HeapProfileSchema } from "./dashboard-checkpoint-heap-report.js";
import { heapProfileFile } from "./dashboard-checkpoint-heap.js";
import { checkpointServe, freeLockPort, trackLoad, walkLaunch, type LaunchInput } from "./dashboard-checkpoint-launch.js";
import { checkpointDataMode, type CheckpointMode } from "./dashboard-checkpoint-options.js";
import { checkpointLaunchKinds, launchInOrder } from "./dashboard-checkpoint-order.js";
import { runCheckpointPairs } from "./dashboard-checkpoint-pairs.js";
import {
  backendAttribution, checkpointMeasures, SEEDED_BUNDLE_RSS_TARGETS, checkpointTable, inclusiveList, laneAttribution, parseCpuProfile, summarizeMeasure, topInclusive,
  type CheckpointLaunch,
} from "./dashboard-checkpoint-report.js";
import { CHECKPOINT_SCREENS, checkpointProfileFile, RUN_DETAIL_READY } from "./dashboard-checkpoint-screens.js";
import { CHECKPOINT_LANE_PROFILE, CHECKPOINT_PROFILE_FILE } from "./dashboard-checkpoint-serve.js";
import { withCheckpointStore } from "./dashboard-checkpoint-store.js";

type BackendShape = "bundle" | "tsx";

function launchAll(base: Omit<LaunchInput, "kind">, runs: number): Promise<CheckpointLaunch[]> {
  return launchInOrder(checkpointLaunchKinds(runs), kind => walkLaunch({ ...base, kind }));
}

const measureOptions = (mode: CheckpointMode, shape: BackendShape) =>
  mode.kind !== "copy" && shape === "bundle" ? { rssTargets: SEEDED_BUNDLE_RSS_TARGETS } : {};
const runDetailReady = (mode: CheckpointMode) => RUN_DETAIL_READY[mode.kind === "copy" ? "copy" : "seeded"].endpoint;
const runDetailLine = (mode: CheckpointMode) => `Run Detail with Logs reads end at the ${runDetailReady(mode)}; figures with a different endpoint are not comparable.`;
function reportMissing(measures: readonly ReturnType<typeof summarizeMeasure>[]) {
  const missing = measures.filter(measure => measure.runs === 0);
  if (!missing.length) return;
  process.stderr.write(`FAIL missing measurements: ${missing.map(row => row.name).join(", ")}\n`);
  process.exitCode = 1;
}

function attribution(profiled: CheckpointLaunch, output: string, files: readonly Capture[]): string {
  const checkout = process.cwd();
  const captured = (file: string): unknown => {
    const entry = files.find(item => item.id === file);
    if (entry === undefined) throw new Error(`checkpoint-capture-missing: ${file}`);
    return readArtifact(output, entry);
  };
  const cpu = (name: string, value: unknown) => runBench(name, { cpu: measurement(parseCpuProfile) }, { cpu: value }).cpu;
  const backendProfile = cpu(CHECKPOINT_PROFILE_FILE, captured(CHECKPOINT_PROFILE_FILE));
  const backend = backendAttribution(profiled, backendProfile, checkout);
  const lanes = files.filter(entry => CHECKPOINT_LANE_PROFILE.test(entry.id)).sort((a, b) => a.id.localeCompare(b.id))
    .map(entry => laneAttribution(profiled, { name: entry.id.replace(/\.cpuprofile$/u, "").replace(/^lane-/u, ""),
      profile: cpu(entry.id, readArtifact(output, entry)) }, { backendStartUs: backendProfile.startUs, checkout }));
  const browser = CHECKPOINT_SCREENS.map(screen => {
    const file = checkpointProfileFile(screen);
    return inclusiveList(`${screen} first read: browser main thread`, topInclusive(cpu(file, captured(file)), { checkout }));
  });
  return [backend, ...lanes, ...browser, heapSection(profiled, output, files)].join("\n\n");
}

const HeapCaptureSchema = z.strictObject({ attempts: HeapAttemptsSchema });

function validHeapProfile(output: string, entry: Capture) {
  const { attempts } = HeapCaptureSchema.parse(entry.data);
  const name = `checkpoint-heap-profile-invalid: ${entry.id} attempts=${String(attempts.length)}`;
  try {
    return runBench(name, { profile: HeapProfileSchema }, { profile: readArtifact(output, entry) }).profile;
  } catch (cause) {
    if (!(cause instanceof BenchResultError)) throw cause;
    throw new BenchResultError(`${cause.message}; ${heapAttemptList(attempts)}`, { cause });
  }
}

function heapSection(profiled: CheckpointLaunch, output: string, files: readonly Capture[]): string {
  const moments = ["ready", "peak", "quit"];
  const last = files.findLast(entry => entry.role.startsWith("growth-") && entry.id.endsWith(".heapprofile"));
  const profiles = files.flatMap(entry => {
    const file = heapProfileFile(entry.id);
    if (file === undefined) return [];
    const profile = validHeapProfile(output, entry);
    if (file.moment === "peak" && entry.role !== last?.role) return [];
    return [{ ...file, profile }];
  }).sort((a, b) => moments.indexOf(a.moment) - moments.indexOf(b.moment) || a.thread.localeCompare(b.thread));
  if (!profiles.some(entry => entry.moment === "ready" && entry.thread === "main")) throw new Error("checkpoint-heap-profile-missing");
  const { heapReady, heapPeak, heapGrowth, rssPeakBytes } = profiled.probe;
  const mib = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  const lines = [heapBreakdownList("Backend memory at ready, profiled launch", heapReady)];
  if (heapPeak === null) {
    lines.push(`**Backend memory at peak RSS, profiled launch: RSS ${mib(rssPeakBytes)}, unmeasured**`);
    if (heapGrowth !== undefined) lines.push(heapBreakdownList("Backend memory at last growth, profiled launch", heapGrowth));
  } else lines.push(heapBreakdownList("Backend memory at peak RSS, profiled launch", heapPeak));
  if (last !== undefined) {
    if (last.rssBytes === null) throw new Error("checkpoint-allocation-rss-missing");
    lines.push(`Allocation profiles requested at RSS ${mib(last.rssBytes)} for the last growth capture.`);
  }
  return [...lines, heapAttribution(profiles, process.cwd())].join("\n\n");
}

type RunOptions = { shape: BackendShape; runs: number; warmReads: number; output: string; signal: AbortSignal };

async function collectCheckpoint<T>(output: string, run: (captures: Ledger) => Promise<T>) {
  if (readdirSync(output).length > 0) throw new Error("checkpoint-output-not-empty");
  const captures = createLedger();
  const result = await run(captures);
  requireCaptures(captures, output);
  return { result, files: captures.entries.filter(isArtifact) };
}

async function runCheckpoint(mode: Exclude<CheckpointMode, { kind: "compare" }>, options: RunOptions, captures: Ledger) {
  const serve = await checkpointServe(options.shape);
  const stopLoad = trackLoad();
  try {
    const launches = await withCheckpointStore(mode, async store => launchAll({ captures, serve, ...store, targets: await store.targets(), warmReads: options.warmReads, output: options.output,
      signal: options.signal, lockPort: await freeLockPort() }, options.runs));
    checkScreenTrials(launches.filter(launch => launch.kind === "timed"), options.runs, options.warmReads);
    const measures = checkpointMeasures(launches.filter(launch => launch.kind === "timed"), CHECKPOINT_SCREENS, measureOptions(mode, options.shape)).map(summarizeMeasure);
    const [firstUse, relaunch, profiled] = (["first-use", "relaunch", "profiled"] as const).map(kind => launches.find(launch => launch.kind === kind));
    if (firstUse === undefined || relaunch === undefined || profiled === undefined) throw new Error("checkpoint-launch-missing");
    return { launches, measures, firstUseReadyMs: firstUse.backendReadyMs, relaunchReadyMs: relaunch.backendReadyMs, profiled, load: stopLoad() };
  } finally { stopLoad(); }
}

const backendLabel = (shape: BackendShape) => shape === "bundle" ? "bundle" : "from source through tsx";
const writePrivate = (path: string, text: string) => { writeFileSync(path, text, { mode: 0o600, flag: "wx" }); };

async function reportCheckpoint(mode: Exclude<CheckpointMode, { kind: "compare" }>, options: RunOptions): Promise<void> {
  const { shape, runs, warmReads, output } = options;
  const { result, files } = await collectCheckpoint(output, captures => runCheckpoint(mode, options, captures));
  const commit = benchGit(), dataMode = checkpointDataMode(mode);
  const table = [`Dashboard checkpoint on ${commit}, ${dataMode}, backend ${backendLabel(shape)}, Node ${process.version}, ${String(runs)} timed launches, ${String(warmReads)} warm passes each.`,
    hostLoadLine(result.load), runDetailLine(mode),
    `First use after the ${mode.kind === "copy" ? "clone" : "seeding"} reached backend ready in ${result.firstUseReadyMs.toFixed(0)} ms (one sample, outside the table).`,
    `A relaunch started once the last timed quit's finisher had exited and released the lifetime lock reached backend ready in ${result.relaunchReadyMs.toFixed(0)} ms (one sample, outside the table).`,
    "", checkpointTable(result.measures)].join("\n");
  const summary = `${table}\n\n${attribution(result.profiled, output, files)}`;
  writePrivate(join(output, "report.json"), `${JSON.stringify({ commit, dataMode, runDetailReady: runDetailReady(mode), ...(mode.kind === "copy" ? { profile: mode.profile } : { seeded: mode.size }),
    backend: shape, node: process.version, ...result, profiled: undefined }, null, 2)}\n`);
  writePrivate(join(output, "checkpoint.md"), `${summary}\n`);
  process.stdout.write(`${summary}\n`);
  process.stderr.write(`Checkpoint report, CPU profiles and heap profiles written to ${output}\n`);
  reportMissing(result.measures);
}

async function reportComparison(mode: Extract<CheckpointMode, { kind: "compare" }>, options: RunOptions): Promise<void> {
  const { shape, runs, warmReads, output } = options;
  const { result } = await collectCheckpoint(output, captures => runCheckpointPairs({
    captures, ...mode, shape, pairs: runs, warmReads, output, signal: options.signal,
  }));
  const summarize = (launches: readonly CheckpointLaunch[]) => checkpointMeasures(launches, CHECKPOINT_SCREENS, measureOptions(mode, shape)).map(summarizeMeasure);
  for (const side of [result.base, result.head]) checkScreenTrials(side, runs, warmReads);
  const base = summarize(result.base), head = summarize(result.head), dataMode = checkpointDataMode(mode);
  const table = [`Dashboard checkpoint comparison, base ${mode.base} and head ${mode.head}, ${dataMode} for each, backend ${backendLabel(shape)}, Node ${process.version}, ${String(runs)} interleaved pairs of timed launches, ${String(warmReads)} warm passes each.`,
    hostLoadLine(result.load), runDetailLine(mode), "", comparisonTable(base, head)].join("\n");
  writePrivate(join(output, "report.json"), `${JSON.stringify({ dataMode, runDetailReady: runDetailReady(mode), seeded: mode.size, base: { commit: mode.base, measures: base, launches: result.base },
    head: { commit: mode.head, measures: head, launches: result.head }, backend: shape, node: process.version, load: result.load }, null, 2)}\n`);
  writePrivate(join(output, "checkpoint.md"), `${table}\n`);
  process.stdout.write(`${table}\n`);
  process.stderr.write(`Checkpoint comparison report written to ${output}\n`);
  reportMissing([...base, ...head]);
}

export function runCheckpointCommand(mode: CheckpointMode, options: RunOptions): Promise<void> {
  return mode.kind === "compare" ? reportComparison(mode, options) : reportCheckpoint(mode, options);
}
