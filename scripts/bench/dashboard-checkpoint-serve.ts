import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { BACKEND_BUNDLE } from "../../src/backend/app/host/backend-entry.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { createHeapProbe, HeapBreakdownSchema } from "./dashboard-checkpoint-heap.js";
import { bindSeededWorkspace, isSeededStoreWorkspace } from "./seeded-store-binding.js";

const CHECKPOINT_STALL_MS = 50;
export const CHECKPOINT_PROBE_FILE = "probe.json";
export const CHECKPOINT_PROFILE_FILE = "backend.cpuprofile";
export const CHECKPOINT_LANE_PROFILE = /^lane-([a-z]+)-\d+\.cpuprofile$/u;
const LaneReplySchema = z.object({ id: z.int(), result: z.object({ profile: z.unknown() }).optional() });
export const CHECKPOINT_FINISHER_FILE = "finisher.json";
export const CHECKPOINT_FINISHER_PID_FILE = "finisher.pid";
export const CHECKPOINT_FINISHER_PROFILE_FILE = "finisher.cpuprofile";
export const CHECKPOINT_SERVE_ENTRY = "dashboard-checkpoint-serve";
export const CHECKPOINT_FINISHER_ENTRY = "dashboard-checkpoint-finish";
const CHECKPOINT_LOCK_PORT_FILE = "lock-port";
const sampleMs = 10;
const rssEverySamples = 50;
const FINISHER_WAIT_MS = 660_000;
const finisherPollMs = 100;

export const CheckpointProbeSchema = z.strictObject({
  pid: z.int().positive(),
  readyEpochMs: z.number().positive(),
  quitEpochMs: z.number().positive(),
  quitMs: z.number().nonnegative(),
  rssReadyBytes: z.int().positive(),
  rssPeakBytes: z.int().positive(),
  rssQuitBytes: z.int().positive(),
  stalls: z.array(z.strictObject({ atEpochMs: z.number().positive(), ms: z.number().positive() })),
  heapReady: HeapBreakdownSchema,
  heapPeak: HeapBreakdownSchema,
  profileStartEpochMs: z.number().positive().optional(),
});
export type CheckpointProbe = z.infer<typeof CheckpointProbeSchema>;
export const CheckpointFinisherSchema = z.strictObject({ pid: z.int().positive(), endEpochMs: z.number().positive(), code: z.int() });
type CheckpointFinisher = z.infer<typeof CheckpointFinisherSchema>;

export function createStallSampler(intervalMs: number, thresholdMs: number, readyMs: number) {
  const stalls: CheckpointProbe["stalls"] = [];
  let last = readyMs;
  return {
    stalls,
    sample(monotonicMs: number, epochMs: number) {
      const late = monotonicMs - last - intervalMs;
      last = monotonicMs;
      if (late > thresholdMs) stalls.push({ atEpochMs: epochMs, ms: late });
    },
  };
}

export function checkpointProbeMode(directory: string): "timed" | "profiled" {
  const mode = /^relay-checkpoint-(timed|profiled)-[\w-]{6}$/u.exec(basename(directory))?.[1];
  if ((mode !== "timed" && mode !== "profiled") || dirname(directory) !== realpathSync(tmpdir())
    || realpathSync(directory) !== directory || (lstatSync(directory).mode & 0o777) !== 0o700) {
    throw new Error("checkpoint-probe-path-refused");
  }
  return mode;
}

export function laneProfileFile(title: string, workerId: string): string | undefined {
  const lane = /relay-dashboard-read-([a-z]+)$/u.exec(title)?.[1];
  return lane === undefined || !/^\d+$/u.test(workerId) ? undefined : `lane-${lane}-${workerId}.cpuprofile`;
}

function startLaneProfiles(session: Session, directory: string): () => void {
  const lanes = new Map<string, string>(), stops = new Map<number, string>();
  let messageId = 0;
  const send = (sessionId: string, method: string) => {
    const id = ++messageId;
    session.post("NodeWorker.sendMessageToWorker", { sessionId, message: JSON.stringify({ id, method }) });
    return id;
  };
  session.on("NodeWorker.attachedToWorker", ({ params }) => {
    const file = laneProfileFile(params.workerInfo.title, params.workerInfo.workerId);
    if (file !== undefined) {
      lanes.set(params.sessionId, file);
      send(params.sessionId, "Profiler.enable");
      send(params.sessionId, "Profiler.start");
    }
    send(params.sessionId, "Runtime.runIfWaitingForDebugger");
  });
  session.on("NodeWorker.detachedFromWorker", ({ params }) => { lanes.delete(params.sessionId); });
  session.on("NodeWorker.receivedMessageFromWorker", ({ params }) => {
    const reply = LaneReplySchema.parse(JSON.parse(params.message));
    const file = stops.get(reply.id);
    if (file === undefined) return;
    if (reply.result === undefined) throw new Error("checkpoint-lane-profile-stop-failed");
    writeFileSync(join(directory, file), JSON.stringify(reply.result.profile), { mode: 0o600 });
  });
  session.post("NodeWorker.enable", { waitForDebuggerOnStart: true });
  return () => {
    for (const [sessionId, file] of lanes) stops.set(send(sessionId, "Profiler.stop"), file);
    lanes.clear();
  };
}

export function writeCheckpointLockPort(directory: string, port: number): void {
  checkpointProbeMode(directory);
  writeFileSync(join(directory, CHECKPOINT_LOCK_PORT_FILE), String(z.int().min(1).max(65535).parse(port)), { mode: 0o600, flag: "wx" });
}

export function checkpointLockPort(directory: string): number {
  checkpointProbeMode(directory);
  return z.coerce.number().int().min(1).max(65535).parse(readFileSync(join(directory, CHECKPOINT_LOCK_PORT_FILE), "utf8"));
}

export function checkpointFinisherLaunch(directory: string, environment: NodeJS.ProcessEnv, serve: { path: string; bundled: boolean }) {
  const profile = checkpointProbeMode(directory) === "profiled"
    ? ["--cpu-prof", "--cpu-prof-dir", directory, "--cpu-prof-name", CHECKPOINT_FINISHER_PROFILE_FILE] : [];
  const entry = join(dirname(serve.path), `${CHECKPOINT_FINISHER_ENTRY}.${serve.bundled ? "js" : "ts"}`);
  return Object.freeze({ command: process.execPath, environment, cwd: process.cwd(),
    prefixArgs: Object.freeze([...profile, ...(serve.bundled ? [] : ["--import", "tsx"]), entry, directory]) });
}

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}

export async function awaitCheckpointFinisher(directory: string, pendingBackup: () => boolean, signal: AbortSignal): Promise<CheckpointFinisher> {
  const path = join(directory, CHECKPOINT_FINISHER_FILE), deadline = systemClock.monotonicMs() + FINISHER_WAIT_MS;
  const wait = async () => {
    if (systemClock.monotonicMs() >= deadline) throw new Error("checkpoint-finisher-unfinished");
    await delay(finisherPollMs, undefined, { signal });
  };
  while (!existsSync(path)) await wait();
  const finisher = CheckpointFinisherSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  while (running(finisher.pid)) await wait();
  if (finisher.code !== 0) throw new Error("checkpoint-finisher-failed");
  if (pendingBackup()) throw new Error("checkpoint-finisher-backup-pending");
  return finisher;
}

function startBackendProfile(directory: string) {
  const session = new Session();
  session.connect();
  session.post("Profiler.enable");
  session.post("Profiler.start");
  return {
    startEpochMs: systemClock.nowMs(),
    stopLanes: startLaneProfiles(session, directory),
    write() {
      session.post("Profiler.stop", (error, result) => {
        if (error === null) writeFileSync(join(directory, CHECKPOINT_PROFILE_FILE), JSON.stringify(result.profile), { mode: 0o600 });
      });
    },
  };
}

function isReadyMessage(message: unknown): boolean {
  return typeof message === "object" && message !== null && "type" in message && message.type === "hrauto-dashboard-ready";
}

function startCheckpointProbe(directory: string, onReady?: () => void): void {
  const profiled = checkpointProbeMode(directory) === "profiled";
  const profile = profiled ? startBackendProfile(directory) : undefined;
  const heap = createHeapProbe({ directory, profiled });
  const send = process.send?.bind(process);
  if (send === undefined) throw new Error("checkpoint-probe-channel-required");
  let sampler: ReturnType<typeof createStallSampler> | undefined;
  let ready: { epochMs: number; rss: number } | undefined;
  let peak = 0, samples = 0, quit: { at: number; epochMs: number; rss: number } | undefined, timer: NodeJS.Timeout | undefined;
  const markReady = () => {
    if (ready !== undefined) return;
    sampler = createStallSampler(sampleMs, CHECKPOINT_STALL_MS, systemClock.monotonicMs());
    ready = { epochMs: systemClock.nowMs(), rss: process.memoryUsage.rss() };
    onReady?.();
    peak = ready.rss;
    void heap.ready(ready.rss);
    timer = setInterval(() => {
      sampler?.sample(systemClock.monotonicMs(), systemClock.nowMs());
      if (++samples % rssEverySamples !== 0) return;
      const rss = process.memoryUsage.rss();
      peak = Math.max(peak, rss);
      void heap.rss(rss);
    }, sampleMs).unref();
  };
  Object.defineProperty(process, "send", { configurable: true, value(...args: unknown[]): unknown {
    if (isReadyMessage(args[0])) markReady();
    return Reflect.apply(send, process, args);
  } });
  process.prependListener("SIGTERM", () => {
    if (quit === undefined) {
      profile?.stopLanes();
      clearInterval(timer);
      sampler?.sample(systemClock.monotonicMs(), systemClock.nowMs());
      quit = { at: systemClock.monotonicMs(), epochMs: systemClock.nowMs(), rss: process.memoryUsage.rss() };
      heap.quit();
    }
    if (process.listenerCount("SIGTERM") === 1) process.exit(1);
  });
  process.on("exit", () => {
    profile?.write();
    if (ready === undefined || sampler === undefined || quit === undefined) return;
    writeFileSync(join(directory, CHECKPOINT_PROBE_FILE), JSON.stringify(CheckpointProbeSchema.parse({
      pid: process.pid, readyEpochMs: ready.epochMs, quitEpochMs: quit.epochMs, quitMs: systemClock.monotonicMs() - quit.at,
      rssReadyBytes: ready.rss, rssPeakBytes: Math.max(peak, quit.rss), rssQuitBytes: quit.rss, stalls: sampler.stalls, ...heap.result(),
      ...(profile === undefined ? {} : { profileStartEpochMs: profile.startEpochMs }),
    })), { mode: 0o600 });
  });
}

const entryPath = process.argv[1];
if (entryPath !== undefined && (BACKEND_BUNDLE ? basename(entryPath) === `${CHECKPOINT_SERVE_ENTRY}.js` : pathToFileURL(entryPath).href === import.meta.url)) {
  try {
    const [, workspace, directory] = z.tuple([z.literal("--serve-clone"), z.string(), z.string()]).parse(process.argv.slice(2));
    const speed = existsSync(join(directory, "speed-mode")) ? await import("./speed-profile-backend.js") : undefined;
    startCheckpointProbe(directory, speed?.startSpeedProbe(directory));
    if (isSeededStoreWorkspace(workspace)) await bindSeededWorkspace(workspace);
    const [{ serveCloneDashboard }, { detachedShutdownBackup }, { workerBootstrapEnvironment }, { currentBuildId, PARENT_BUILD_ID_ENV }] = await Promise.all([import("./clone-dashboard.js"),
      import("../../src/backend/app/composition/shutdown-backup.js"), import("../../src/models/config/secrets.js"), import("../../src/backend/runtime/build-id.js")]);
    const environment = { ...workerBootstrapEnvironment(), [PARENT_BUILD_ID_ENV]: currentBuildId() };
    const finisher = checkpointFinisherLaunch(directory, environment, { path: entryPath, bundled: BACKEND_BUNDLE });
    await serveCloneDashboard(workspace, { shutdownBackup: detachedShutdownBackup(finisher),
      lockPort: checkpointLockPort(directory) });
  } catch (error) {
    const code = error instanceof Error && /^(?:checkpoint|bench)-(?:[a-z]+-)*[a-z]+$/u.test(error.message) ? error.message : "checkpoint-serve-failed";
    process.stderr.write(`${code}\n`);
    process.exitCode = 1;
  }
}
