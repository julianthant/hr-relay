import { copyFileSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { runtimeProfiles } from "../../src/models/config/define-runtime-isolation.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { withBenchBrowser } from "./clone-browser.js";
import type { HostLoad } from "./dashboard-checkpoint-compare.js";
import { heapProfileFile } from "./dashboard-checkpoint-heap.js";
import type { CheckpointLaunch } from "./dashboard-checkpoint-report.js";
import { walkCheckpointScreens, type CheckpointTargets } from "./dashboard-checkpoint-screens.js";
import {
  awaitCheckpointFinisher, CHECKPOINT_FINISHER_ENTRY, CHECKPOINT_FINISHER_PID_FILE, CHECKPOINT_FINISHER_PROFILE_FILE, CHECKPOINT_LANE_PROFILE, CHECKPOINT_PROBE_FILE, CHECKPOINT_PROFILE_FILE, CHECKPOINT_SERVE_ENTRY, CheckpointProbeSchema,
  writeCheckpointLockPort,
} from "./dashboard-checkpoint-serve.js";
import type { SeededSignin } from "./seeded-store-signin.js";

export type ServeEntry = Readonly<{ entry: string; execArgv: readonly string[]; packaged?: boolean }>;
export type LaunchInput = {
  kind: CheckpointLaunch["kind"]; serve: ServeEntry; workspace: string; profileId: string; targets: CheckpointTargets;
  warmReads: number; output: string; signal: AbortSignal; retainClone: () => void; lockPort: number;
  checkout?: string; signin?: SeededSignin;
  speed?: import("./speed-profile-session.js").SpeedSession;
};
export type PendingLaunch = { launch: Omit<CheckpointLaunch, "finisherMs">; finish: () => Promise<CheckpointLaunch> };

export function trackLoad(): () => HostLoad {
  const start = loadavg(), peak = [...start];
  const timer = setInterval(() => { loadavg().forEach((value, index) => { peak[index] = Math.max(peak[index] ?? 0, value); }); }, 5000);
  return () => {
    clearInterval(timer);
    return { cpus: availableParallelism(), oneMinute: { start: start[0], peak: peak[0] }, fiveMinute: { start: start[1], peak: peak[1] } };
  };
}

async function walkScreens(input: LaunchInput, session: import("./clone-browser.js").BenchBrowserSession) {
  await input.speed?.beforeWalk(session);
  const result = await walkCheckpointScreens(session, input.targets, {
    afterQueue: input.speed?.afterQueue.bind(input.speed),
    warmReads: input.warmReads, traceDirectory: input.kind === "profiled" ? input.output : undefined,
  });
  await input.speed?.afterWalk(session);
  return result;
}

export async function walkLaunch(input: LaunchInput): Promise<PendingLaunch> {
  const { kind, serve, workspace, profileId, output, signal, retainClone, lockPort, checkout = process.cwd(), signin } = input;
  signal.throwIfAborted();
  const directory = mkdtempSync(join(realpathSync(tmpdir()), `relay-checkpoint-${kind === "profiled" ? "profiled" : "timed"}-`));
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
    writeCheckpointLockPort(directory, lockPort);
    input.speed?.prepare(directory);
    const browser = serve.packaged === true ? (await import("./speed-profile-package.js")).withPackagedBrowser : withBenchBrowser;
    const launchEpochMs = systemClock.nowMs();
    started = true;
    const walk = await browser({ workspace, checkout, profileId, signal, retainClone: retain,
      speed: input.speed, probeSocket: directory, serveEntry: serve.entry, serveExecArgv: serve.execArgv, ...(signin === undefined ? {} : { seeded: signin }) },
    session => walkScreens(input, session));
    input.speed?.collect(directory, launchEpochMs);
    const probe = CheckpointProbeSchema.parse(JSON.parse(readFileSync(join(directory, CHECKPOINT_PROBE_FILE), "utf8")));
    const launch = { kind, launchEpochMs, backendReadyMs: probe.readyEpochMs - launchEpochMs, probe, ...walk };
    process.stderr.write(`Checkpoint launch finished: ${kind}, backend ready in ${launch.backendReadyMs.toFixed(0)} ms\n`);
    return { launch, finish: async () => {
      try {
        const finisher = await waitForFinisher();
        if (finisher === undefined) throw new Error("checkpoint-finisher-missing");
        if (kind === "profiled") collectProfiles(directory, output);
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

function collectProfiles(directory: string, output: string): void {
  const lanes = readdirSync(directory).filter(file => CHECKPOINT_LANE_PROFILE.test(file));
  if (lanes.length === 0) throw new Error("checkpoint-lane-profile-missing");
  for (const file of [CHECKPOINT_PROFILE_FILE, CHECKPOINT_FINISHER_PROFILE_FILE, ...lanes]) copyFileSync(join(directory, file), join(output, file));
  for (const name of readdirSync(directory).filter(file => heapProfileFile(file) !== undefined)) copyFileSync(join(directory, name), join(output, name));
}

export async function freeLockPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen({ port: 0, host: "127.0.0.1", exclusive: true }, resolve); });
  const address = server.address();
  await new Promise<void>(resolve => { server.close(() => { resolve(); }); });
  if (address === null || typeof address === "string") throw new Error("checkpoint-lock-port-missing");
  return address.port;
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
