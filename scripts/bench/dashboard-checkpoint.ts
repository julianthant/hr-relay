import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { RUNTIME_PROFILE_ENV } from "../../src/models/config/secrets.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { withBenchBrowser } from "./clone-browser.js";
import { heapProfileFile } from "./dashboard-checkpoint-heap.js";
import {
  backendAttribution, checkpointMeasures, checkpointTable, heapAttribution, heapBreakdownList, inclusiveList, laneAttribution, parseCpuProfile, parseTraceProfile, summarizeMeasure, topInclusive,
  type CheckpointLaunch,
} from "./dashboard-checkpoint-report.js";
import { CHECKPOINT_SCREENS, checkpointTraceFile, walkCheckpointScreens, type CheckpointTargets } from "./dashboard-checkpoint-screens.js";
import {
  awaitCheckpointFinisher, CHECKPOINT_FINISHER_PROFILE_FILE, CHECKPOINT_LANE_PROFILE, CHECKPOINT_PROBE_FILE, CHECKPOINT_PROFILE_FILE, CheckpointProbeSchema,
  writeCheckpointLockPort,
} from "./dashboard-checkpoint-serve.js";
import { prepareBenchProfile, withBenchProfileClone } from "./profile-clone.js";

const usage = `npm run web:build
node --import tsx scripts/bench/dashboard-checkpoint.ts <development|staging> [--runs 5] [--warm 3] [--output <private-directory>] [--tsx]
Builds the backend bundle and serves it with plain node, as dashboard:prod does; --tsx runs the backend from source
through tsx instead, and its figures are not comparable with bundle figures.
Profiles every dashboard screen on one private clone of the stopped copy: one first-use launch, --runs timed
restarts, one relaunch started right after the last timed quit and one profiled restart. Each quit hands its backup to
the detached finisher, as the installed app does, and every launch and finisher share one lifetime lock port.
Prints the checkpoint table and writes the report, the backend, read-lane and finisher CPU profiles, the backend heap
profiles and one browser trace per screen to the output directory.`;

const fixed = (value: number | undefined) => (value ?? 0).toFixed(2);
const TargetSchema = z.strictObject({ runId: z.uuid(), day: z.iso.date() });
type BackendShape = "bundle" | "tsx";
type ServeEntry = Readonly<{ entry: string; execArgv: readonly string[] }>;
type LaunchInput = {
  kind: CheckpointLaunch["kind"]; serve: ServeEntry; workspace: string; profileId: string; targets: CheckpointTargets;
  warmReads: number; output: string; signal: AbortSignal; retainClone: () => void; lockPort: number;
};

async function readTargets(stateRoot: string): Promise<CheckpointTargets> {
  const { openReadOnlyDatabase } = await import("../../src/backend/storage/sqlite/readonly-authority-snapshot.js");
  const database = openReadOnlyDatabase(join(stateRoot, "state.db"), 250);
  try {
    const latest = (filter: string) => database.prepare(`SELECT id AS runId, local_day AS day FROM runs
      WHERE state = 'terminal' AND outcome = 'done' AND ${filter}
      ORDER BY enqueued_at DESC, id DESC LIMIT 1`).get();
    const logs = TargetSchema.safeParse(latest("parent_id IS NULL AND workflow IS NOT 'ocr'")), review = TargetSchema.safeParse(latest("workflow IS 'ocr'"));
    if (!logs.success) throw new Error("checkpoint-logs-run-missing");
    if (!review.success) throw new Error("checkpoint-review-run-missing");
    return { logs: logs.data, review: review.data };
  } finally { database.close(); }
}

function trackLoad() {
  const start = loadavg(), peak = [...start];
  const timer = setInterval(() => { loadavg().forEach((value, index) => { peak[index] = Math.max(peak[index] ?? 0, value); }); }, 5000);
  return () => {
    clearInterval(timer);
    return { cpus: availableParallelism(), oneMinute: { start: start[0], peak: peak[0] }, fiveMinute: { start: start[1], peak: peak[1] } };
  };
}

type PendingLaunch = { launch: Omit<CheckpointLaunch, "finisherMs">; finish: () => Promise<CheckpointLaunch> };

async function walkLaunch(input: LaunchInput): Promise<PendingLaunch> {
  const { kind, serve, workspace, profileId, targets, warmReads, output, signal, retainClone, lockPort } = input;
  const directory = mkdtempSync(join(realpathSync(tmpdir()), `relay-checkpoint-${kind === "profiled" ? "profiled" : "timed"}-`));
  const cleanup = () => { rmSync(directory, { recursive: true, force: true }); };
  try {
    writeCheckpointLockPort(directory, lockPort);
    const launchEpochMs = systemClock.nowMs();
    const walk = await withBenchBrowser({ workspace, checkout: process.cwd(), profileId, signal, retainClone,
      probeSocket: directory, serveEntry: serve.entry, serveExecArgv: serve.execArgv },
    session => walkCheckpointScreens(session, targets, { warmReads, traceDirectory: kind === "profiled" ? output : undefined }));
    const probe = CheckpointProbeSchema.parse(JSON.parse(readFileSync(join(directory, CHECKPOINT_PROBE_FILE), "utf8")));
    const launch = { kind, launchEpochMs, backendReadyMs: probe.readyEpochMs - launchEpochMs, probe, ...walk };
    process.stderr.write(`Checkpoint launch finished: ${kind}, backend ready in ${launch.backendReadyMs.toFixed(0)} ms\n`);
    return { launch, finish: () => finishLaunch(launch, { directory, workspace, output, signal, retainClone }).finally(cleanup) };
  } catch (error) { cleanup(); throw error; }
}

async function finishLaunch(launch: PendingLaunch["launch"], input: Pick<LaunchInput, "workspace" | "output" | "signal" | "retainClone"> & { directory: string }) {
  const { directory, workspace, output, signal, retainClone } = input;
  const { hasPendingShutdownBackup } = await import("../../src/backend/storage/maintenance/shutdown-backup-launch.js");
  const finisher = await awaitCheckpointFinisher(directory, () => hasPendingShutdownBackup(workspace), signal)
    .catch((error: unknown) => { retainClone(); throw error; });
  if (launch.kind === "profiled") {
    const lanes = readdirSync(directory).filter(file => CHECKPOINT_LANE_PROFILE.test(file));
    if (lanes.length === 0) throw new Error("checkpoint-lane-profile-missing");
    for (const file of [CHECKPOINT_PROFILE_FILE, CHECKPOINT_FINISHER_PROFILE_FILE, ...lanes]) copyFileSync(join(directory, file), join(output, file));
    for (const name of readdirSync(directory).filter(file => heapProfileFile(file) !== undefined)) copyFileSync(join(directory, name), join(output, name));
  }
  return { ...launch, finisherMs: finisher.endEpochMs - launch.probe.quitEpochMs };
}

async function freeLockPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen({ port: 0, host: "127.0.0.1", exclusive: true }, resolve); });
  const address = server.address();
  await new Promise<void>(resolve => { server.close(() => { resolve(); }); });
  if (address === null || typeof address === "string") throw new Error("checkpoint-lock-port-missing");
  return address.port;
}

async function launchAll(base: Omit<LaunchInput, "kind">, runs: number): Promise<CheckpointLaunch[]> {
  const finished: CheckpointLaunch[] = [];
  for (const kind of ["first-use", ...Array.from({ length: runs }, () => "timed" as const)] as const) {
    const pending = await walkLaunch({ ...base, kind });
    if (finished.length < runs) { finished.push(await pending.finish()); continue; }
    const [previous, relaunch] = await Promise.all([pending.finish(), walkLaunch({ ...base, kind: "relaunch" })]);
    finished.push(previous, await relaunch.finish());
  }
  finished.push(await (await walkLaunch({ ...base, kind: "profiled" })).finish());
  return finished;
}

function attribution(profiled: CheckpointLaunch, output: string): string {
  const checkout = process.cwd();
  const read = (file: string) => parseCpuProfile(JSON.parse(readFileSync(join(output, file), "utf8")));
  const backendProfile = read(CHECKPOINT_PROFILE_FILE);
  const backend = backendAttribution(profiled, backendProfile, checkout);
  const lanes = readdirSync(output).filter(file => CHECKPOINT_LANE_PROFILE.test(file)).sort().map(file => laneAttribution(profiled,
    { name: file.replace(/\.cpuprofile$/u, "").replace(/^lane-/u, ""), profile: read(file) }, { backendStartUs: backendProfile.startUs, checkout }));
  const browser = CHECKPOINT_SCREENS.map(screen => {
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

async function checkpointServe(shape: BackendShape): Promise<ServeEntry> {
  if (shape === "tsx") return { entry: "dashboard-checkpoint-serve.ts", execArgv: ["--import", "tsx"] };
  const { buildBackend, buildRelay } = await import("../build/backend.js");
  const { BACKEND_BUILD_DIR } = await import("../../src/backend/app/host/backend-entry.js");
  const workers = join(BACKEND_BUILD_DIR, await buildRelay({ pins: [process.pid] }));
  const outdir = fileURLToPath(new URL("../../dist/dashboard-checkpoint", import.meta.url));
  const generation = await buildBackend(outdir, { "dashboard-checkpoint-serve": "scripts/bench/dashboard-checkpoint-serve.ts" }, undefined, workers);
  return { entry: join(outdir, generation, "dashboard-checkpoint-serve.js"), execArgv: [] };
}

async function runCheckpoint(profile: "development" | "staging", options: { shape: BackendShape; runs: number; warmReads: number; output: string; signal: AbortSignal }) {
  const serve = await checkpointServe(options.shape);
  const stopLoad = trackLoad();
  try {
    const launches = await withBenchProfileClone(profile, async (workspace, retainClone) => {
      const { stateRoot, activeProfileId } = await prepareBenchProfile(workspace);
      const targets = await readTargets(stateRoot);
      return launchAll({ serve, workspace, profileId: activeProfileId, targets, warmReads: options.warmReads, output: options.output,
        signal: options.signal, retainClone, lockPort: await freeLockPort() }, options.runs);
    });
    const measures = checkpointMeasures(launches.filter(launch => launch.kind === "timed"), CHECKPOINT_SCREENS).map(summarizeMeasure);
    const [firstUse, relaunch, profiled] = (["first-use", "relaunch", "profiled"] as const).map(kind => launches.find(launch => launch.kind === kind));
    if (firstUse === undefined || relaunch === undefined || profiled === undefined) throw new Error("checkpoint-launch-missing");
    return { launches, measures, firstUseReadyMs: firstUse.backendReadyMs, relaunchReadyMs: relaunch.backendReadyMs, profiled, load: stopLoad() };
  } finally { stopLoad(); }
}

const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  runs: { type: "string", default: "5" }, warm: { type: "string", default: "3" }, output: { type: "string" }, tsx: { type: "boolean" }, help: { type: "boolean" },
} });
if (values.help === true) process.stdout.write(`${usage}\n`);
else {
  const [profile] = z.tuple([z.enum(["development", "staging"])]).parse(positionals);
  const runs = z.coerce.number().int().min(1).max(20).parse(values.runs), warmReads = z.coerce.number().int().min(1).max(10).parse(values.warm);
  const shape: BackendShape = values.tsx === true ? "tsx" : "bundle";
  const output = values.output ?? mkdtempSync(join(realpathSync(tmpdir()), "relay-checkpoint-report-"));
  process.env[RUNTIME_PROFILE_ENV] = profile;
  const stop = new AbortController();
  const interrupt = () => { stop.abort(new Error("checkpoint-interrupted")); };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    const result = await runCheckpoint(profile, { shape, runs, warmReads, output, signal: stop.signal });
    const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const { oneMinute, fiveMinute, cpus } = result.load;
    const table = [`Dashboard checkpoint on ${commit}, ${profile} clone, backend ${shape === "bundle" ? "bundle" : "from source through tsx"}, Node ${process.version}, ${String(runs)} timed launches, ${String(warmReads)} warm passes each.`,
      `Host load on ${String(cpus)} CPUs: 1-minute ${fixed(oneMinute.start)} at start and ${fixed(oneMinute.peak)} at peak; 5-minute ${fixed(fiveMinute.start)} at start and ${fixed(fiveMinute.peak)} at peak.`,
      `First use after the clone reached backend ready in ${result.firstUseReadyMs.toFixed(0)} ms (one sample, outside the table).`,
      `A relaunch started as soon as the last timed quit returned, with its backup still finishing, reached backend ready in ${result.relaunchReadyMs.toFixed(0)} ms (one sample, outside the table).`,
      "", checkpointTable(result.measures)].join("\n");
    writeFileSync(join(output, "report.json"), `${JSON.stringify({ commit, profile, backend: shape, node: process.version, ...result, profiled: undefined }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    const summary = `${table}\n\n${attribution(result.profiled, output)}`;
    writeFileSync(join(output, "checkpoint.md"), `${summary}\n`, { mode: 0o600, flag: "wx" });
    process.stdout.write(`${summary}\n`);
    process.stderr.write(`Checkpoint report, CPU profile, heap profiles and traces written to ${output}\n`);
    if (result.measures.some(measure => measure.runs === 0)) process.exitCode = 1;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}
