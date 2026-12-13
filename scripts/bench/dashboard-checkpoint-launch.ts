import { benchDirectory, listenBench } from "./profile-launch.js";
import { constants, copyFileSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { availableParallelism, loadavg } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { runtimeProfiles } from "../../src/models/config/define-runtime-isolation.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { withBenchBrowser } from "./clone-browser.js";
import { CapturePacketSchema, isArtifact, requestCapture, requireCaptures, type Capture, type Ledger } from "./dashboard-checkpoint-captures.js";
import type { HostLoad } from "./dashboard-checkpoint-compare.js";
import { heapReadings } from "./dashboard-checkpoint-heap.js";
import { parseCpuProfile, type CheckpointLaunch } from "./dashboard-checkpoint-report.js";
import { walkCheckpointScreens, type CheckpointTargets } from "./dashboard-checkpoint-screens.js";
import {
  awaitCheckpointFinisher, CHECKPOINT_FINISHER_ENTRY, CHECKPOINT_FINISHER_PID_FILE, CHECKPOINT_FINISHER_PROFILE_FILE, CHECKPOINT_PROBE_FILE, CHECKPOINT_SERVE_ENTRY, CheckpointProbeSchema,
  writeCheckpointLockPort,
} from "./dashboard-checkpoint-serve.js";
import type { SeededSignin } from "./seeded-store-signin.js";

export type ServeEntry = Readonly<{ entry: string; execArgv: readonly string[]; packaged?: boolean }>;
export type LaunchInput = {
  captures: Ledger; kind: CheckpointLaunch["kind"]; serve: ServeEntry; workspace: string; profileId: string; targets: CheckpointTargets;
  warmReads: number; output: string; signal: AbortSignal; retainClone: () => void; lockPort: number;
  checkout?: string; signin?: SeededSignin;
  speed?: import("./speed-profile-session.js").SpeedSession;
};
export type PendingLaunch = { launch: Omit<CheckpointLaunch, "finisherMs">; finish: () => Promise<CheckpointLaunch> };

export function trackLoad(): () => HostLoad {
  const start = loadavg(), peak = [...start];
  const timer = setInterval(() => { loadavg().forEach((value, index) => { peak[index] = Math.max(peak[index], value); }); }, 5000);
  return () => {
    clearInterval(timer);
    return { cpus: availableParallelism(), oneMinute: { start: start[0], peak: peak[0] }, fiveMinute: { start: start[1], peak: peak[1] } };
  };
}

async function walkScreens(input: LaunchInput, session: import("./clone-browser.js").BenchBrowserSession) {
  await input.speed?.beforeWalk(session);
  const result = await walkCheckpointScreens(session, input.targets, {
    captures: input.captures, afterQueue: input.speed?.afterQueue.bind(input.speed),
    warmReads: input.warmReads, traceDirectory: input.kind === "profiled" ? input.output : undefined,
  });
  await input.speed?.afterWalk(session);
  return result;
}

export async function walkLaunch(input: LaunchInput): Promise<PendingLaunch> {
  const { captures, kind, serve, workspace, profileId, output, signal, retainClone, lockPort, checkout = process.cwd(), signin } = input;
  signal.throwIfAborted();
  const directory = benchDirectory(`relay-checkpoint-${kind === "profiled" ? "profiled" : "timed"}-`);
  let retained = false, started = false;
  const retain = () => {
    if (retained) return;
    retained = true;
    process.stderr.write(`Checkpoint probe retained for closure verification at ${directory}\n`);
    retainClone();
  };
  const cleanup = () => { if (!retained) rmSync(directory, { recursive: true, force: true }); };
  const waitForFinisher = () => closeLaunchFinisher({ directory, workspace, signal, retain });
  try {
    writeCheckpointLockPort(directory, lockPort, captures.runId);
    input.speed?.prepare(directory);
    const browser = serve.packaged === true ? (await import("./speed-profile-package.js")).withPackagedBrowser : withBenchBrowser;
    const launchEpochMs = systemClock.nowMs();
    const finisherProfile = kind === "profiled" ? requestCapture(captures, CHECKPOINT_FINISHER_PROFILE_FILE) : undefined;
    started = true;
    const walk = await browser({ workspace, checkout, profileId, signal, retainClone: retain,
      speed: input.speed, probeSocket: directory, serveEntry: serve.entry, serveExecArgv: serve.execArgv, ...(signin === undefined ? {} : { seeded: signin }) },
    session => walkScreens(input, session));
    input.speed?.collect(directory, launchEpochMs);
    const probe = readProbe(directory, captures);
    const launch = { kind, launchEpochMs, backendReadyMs: probe.readyEpochMs - launchEpochMs, probe, ...walk };
    process.stderr.write(`Checkpoint launch finished: ${kind}, backend ready in ${launch.backendReadyMs.toFixed(0)} ms\n`);
    return { launch, finish: async () => {
      try {
        const finisher = await waitForFinisher();
        if (finisher === undefined) throw new Error("checkpoint-finisher-missing");
        if (finisherProfile !== undefined) collectProfiles(directory, output, captures, finisherProfile);
        return { ...launch, finisherMs: finisher.endEpochMs - probe.quitEpochMs };
      } finally { cleanup(); }
    } };
  } catch (error) {
    try {
      if (started && !retained) await waitForFinisher();
    } catch (closureError) {
      const message = error instanceof Error ? error.message : String(error);
      throw new AggregateError([error, closureError], `checkpoint-launch-closure-unproved: ${message}`, { cause: closureError });
    } finally { cleanup(); }
    throw error;
  }
}

async function closeLaunchFinisher({ directory, workspace, signal, retain }: {
  directory: string; workspace: string; signal: AbortSignal; retain: () => void;
}) {
  try {
    const { hasPendingShutdownBackup } = await import("../../src/backend/storage/maintenance/shutdown-backup-launch.js");
    const pendingBackup = () => hasPendingShutdownBackup(workspace);
    if (!pendingBackup() && lstatSync(join(directory, CHECKPOINT_FINISHER_PID_FILE), { throwIfNoEntry: false }) === undefined) {
      signal.throwIfAborted();
      return undefined;
    }
    return await awaitCheckpointFinisher(directory, pendingBackup, signal);
  } catch (error) {
    retain();
    throw error;
  }
}

function readProbe(directory: string, captures: Ledger) {
  const packet = CapturePacketSchema.parse(JSON.parse(readFileSync(join(directory, CHECKPOINT_PROBE_FILE), "utf8")));
  if (packet.captures.some(entry => entry.runId !== captures.runId)) throw new Error("checkpoint-capture-run-mismatch");
  captures.entries.push(...packet.captures);
  const raw = CheckpointProbeSchema.omit({ heapReady: true, heapPeak: true, heapGrowth: true }).parse(packet.probe);
  const probe = CheckpointProbeSchema.safeParse({ ...raw, ...heapReadings(packet.captures, raw.rssPeakBytes) });
  if (probe.success) return probe.data;
  requireCaptures({ runId: captures.runId, entries: packet.captures });
  throw probe.error;
}

function collectProfiles(directory: string, output: string, captures: Ledger, finisher: Capture): void {
  for (const entry of captures.entries) {
    if (!isArtifact(entry) || !/\.(?:cpu|heap)profile$/u.test(entry.id)) continue;
    if (entry !== finisher && entry.state !== "measured") continue;
    const source = join(directory, entry.id);
    if (entry === finisher) {
      parseCpuProfile(JSON.parse(readFileSync(source, "utf8")));
      entry.state = "measured";
    }
    copyFileSync(source, join(output, entry.id), constants.COPYFILE_EXCL);
  }
}

export async function freeLockPort(): Promise<number> {
  const server = createServer();
  try { return await listenBench(server); }
  finally { await new Promise<void>(resolve => { server.close(() => { resolve(); }); }); }
}

type ServeCustody = "private" | "development" | "staging";

async function serveBuildLockPort(custody: ServeCustody): Promise<number> {
  return custody === "private" ? await freeLockPort() : runtimeProfiles[custody].launcherLockPort;
}

export async function checkpointServe(shape: "bundle" | "tsx", custody: ServeCustody, pin = process.pid, patch?: import("../build/backend.js").SourcePatch): Promise<ServeEntry> {
  if (shape === "tsx") return { entry: `${CHECKPOINT_SERVE_ENTRY}.ts`, execArgv: ["--import", "tsx"] };
  const { buildBackend, buildRelay } = await import("../build/backend.js");
  const { BACKEND_BUILD_DIR } = await import("../../src/backend/app/host/backend-entry.js");
  const workers = join(BACKEND_BUILD_DIR, await buildRelay({ pins: [z.int().positive().parse(pin)], lockPort: await serveBuildLockPort(custody) }));
  const outdir = fileURLToPath(new URL("../../dist/dashboard-checkpoint", import.meta.url));
  const generation = await buildBackend(outdir, {
    [CHECKPOINT_SERVE_ENTRY]: `scripts/bench/${CHECKPOINT_SERVE_ENTRY}.ts`,
    [CHECKPOINT_FINISHER_ENTRY]: `scripts/bench/${CHECKPOINT_FINISHER_ENTRY}.ts`,
  }, patch, workers);
  return { entry: join(outdir, generation, `${CHECKPOINT_SERVE_ENTRY}.js`), execArgv: [] };
}
