import { enableLaneTrace, laneTrace, onLanePause } from "../../src/backend/storage/sqlite/lane-close-trace.js";
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { BACKEND_BUNDLE } from "../../src/backend/app/host/backend-entry.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { createLedger, requestCapture, saveProfile, type Capture, type Ledger } from "./dashboard-checkpoint-captures.js";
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
const LaunchSchema = z.strictObject({ port: z.int().min(1).max(65535), runId: z.uuid() });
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
  heapPeak: HeapBreakdownSchema.nullable(),
  heapGrowth: HeapBreakdownSchema.optional(),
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

function startLaneProfiles(session: Session, directory: string, captures: Ledger): () => void {
  const lanes = new Map<string, Capture>(), stops = new Map<number, Capture>();
  let started = false;
  let messageId = 0;
  const send = (sessionId: string, method: string, stop?: Capture) => {
    const id = ++messageId;
    if (stop !== undefined) stops.set(id, stop);
    session.post("NodeWorker.sendMessageToWorker", { sessionId, message: JSON.stringify({ id, method }) });
  };
  let model: string | undefined;
  const PausedSchema = z.object({ method: z.literal("Debugger.paused"), params: z.object({ callFrames: z.array(z.object({
    functionName: z.string(), url: z.string().optional(), location: z.object({ lineNumber: z.int(), columnNumber: z.int().optional() }) })) }) });
  let paused: ((frames: z.infer<typeof PausedSchema>["params"]["callFrames"]) => void) | undefined;
  session.on("NodeWorker.receivedMessageFromWorker", ({ params }) => {
    if (paused === undefined || params.sessionId !== model) return;
    const event = PausedSchema.safeParse(JSON.parse(params.message));
    if (event.success) paused(event.data.params.callFrames);
  });
  onLanePause(async () => {
    const id = model;
    if (id === undefined) { laneTrace("model inspector session missing"); return; }
    const frames = new Promise<z.infer<typeof PausedSchema>["params"]["callFrames"]>(resolve => { paused = resolve; });
    send(id, "Debugger.enable");
    send(id, "Debugger.pause");
    const stack = await Promise.race([frames, delay(2_000, undefined)]);
    if (stack === undefined) { laneTrace("script pause unanswered after 2000 ms"); return; }
    for (const { functionName, url, location } of stack.slice(0, 45)) laneTrace(`script ${functionName || "(anonymous)"} ${basename(url ?? "")}:${location.lineNumber + 1}:${location.columnNumber ?? 0}`);
    send(id, "Debugger.resume");
  });
  session.on("NodeWorker.attachedToWorker", ({ params }) => {
    const file = laneProfileFile(params.workerInfo.title, params.workerInfo.workerId);
    if (file !== undefined) {
      started = true;
      if (file.startsWith("lane-model-")) model = params.sessionId;
      lanes.set(params.sessionId, requestCapture(captures, file));
      send(params.sessionId, "Profiler.enable");
      send(params.sessionId, "Profiler.start");
    }
    send(params.sessionId, "Runtime.runIfWaitingForDebugger");
  });
  session.on("NodeWorker.detachedFromWorker", ({ params }) => { lanes.delete(params.sessionId); });
  session.on("NodeWorker.receivedMessageFromWorker", ({ params }) => {
    const raw: unknown = JSON.parse(params.message);
    if (typeof raw !== "object" || raw === null || !("id" in raw)) return;
    const reply = LaneReplySchema.parse(raw);
    const entry = stops.get(reply.id);
    if (entry === undefined) return;
    stops.delete(reply.id);
    laneTrace(`Profiler.stop reply ${entry.id}`);
    saveProfile(directory, entry, reply.result?.profile);
  });
  session.post("NodeWorker.enable", { waitForDebuggerOnStart: true });
  return () => {
    if (!started) requestCapture(captures, "read lanes", "read lanes").state = "lane never started";
    for (const [sessionId, entry] of lanes) {
      laneTrace(`Profiler.stop sent ${entry.id}`);
      send(sessionId, "Profiler.stop", entry);
    }
    lanes.clear();
  };
}

export function writeCheckpointLockPort(directory: string, port: number, runId = createLedger().runId): void {
  checkpointProbeMode(directory);
  writeFileSync(join(directory, CHECKPOINT_LOCK_PORT_FILE), JSON.stringify(LaunchSchema.parse({ port, runId })), { mode: 0o600, flag: "wx" });
}

function readLaunch(directory: string) {
  checkpointProbeMode(directory);
  return LaunchSchema.parse(JSON.parse(readFileSync(join(directory, CHECKPOINT_LOCK_PORT_FILE), "utf8")));
}

export function checkpointLockPort(directory: string): number {
  return readLaunch(directory).port;
}

export function launchLedger(directory: string): Ledger {
  return createLedger(readLaunch(directory).runId);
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

export function startBackendProfile(directory: string, captures: Ledger) {
  const entry = requestCapture(captures, CHECKPOINT_PROFILE_FILE);
  const session = new Session();
  session.connect();
  session.post("Profiler.enable");
  session.post("Profiler.start");
  return {
    startEpochMs: systemClock.nowMs(),
    stopLanes: startLaneProfiles(session, directory, captures),
    write() {
      session.post("Profiler.stop", (error, result) => {
        saveProfile(directory, entry, error === null ? result.profile : undefined);
      });
    },
  };
}

function isReadyMessage(message: unknown): boolean {
  return typeof message === "object" && message !== null && "type" in message && message.type === "hrauto-dashboard-ready";
}

function observePeak(heap: ReturnType<typeof createHeapProbe>, previous: number) {
  const sample = process.memoryUsage();
  const reading = heap.rss(sample);
  if (sample.rss > previous && reading === undefined) void heap.peak(sample);
  return Math.max(previous, sample.rss);
}

function startCheckpointProbe(directory: string, onReady?: () => void): void {
  const profiled = checkpointProbeMode(directory) === "profiled";
  if (profiled) enableLaneTrace();
  const captures = launchLedger(directory);
  const profile = profiled ? startBackendProfile(directory, captures) : undefined;
  const heap = createHeapProbe({ directory, profiled, captures });
  const send = process.send?.bind(process);
  if (send === undefined) throw new Error("checkpoint-probe-channel-required");
  let ready: { epochMs: number; rss: number; sampler: ReturnType<typeof createStallSampler> } | undefined;
  let peak = 0, samples = 0, quit: { at: number; epochMs: number; rss: number } | undefined, timer: NodeJS.Timeout | undefined;
  const markReady = () => {
    if (ready !== undefined) return;
    const sampler = createStallSampler(sampleMs, CHECKPOINT_STALL_MS, systemClock.monotonicMs());
    const memory = process.memoryUsage();
    ready = { epochMs: systemClock.nowMs(), rss: memory.rss, sampler };
    onReady?.();
    peak = ready.rss;
    void heap.ready(memory);
    timer = setInterval(() => {
      sampler.sample(systemClock.monotonicMs(), systemClock.nowMs());
      if (++samples % rssEverySamples !== 0) return;
      peak = observePeak(heap, peak);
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
      ready?.sampler.sample(systemClock.monotonicMs(), systemClock.nowMs());
      const memory = process.memoryUsage();
      quit = { at: systemClock.monotonicMs(), epochMs: systemClock.nowMs(), rss: memory.rss };
      if (quit.rss > peak) void heap.peak(memory);
      heap.quit(quit.rss);
    }
    if (process.listenerCount("SIGTERM") === 1) process.exit(1);
  });
  process.on("exit", () => {
    profile?.write();
    if (ready === undefined || quit === undefined) return;
    const probe = {
      pid: process.pid, readyEpochMs: ready.epochMs, quitEpochMs: quit.epochMs, quitMs: systemClock.monotonicMs() - quit.at,
      rssReadyBytes: ready.rss, rssPeakBytes: Math.max(peak, quit.rss), rssQuitBytes: quit.rss, stalls: ready.sampler.stalls,
      ...(profile === undefined ? {} : { profileStartEpochMs: profile.startEpochMs }),
    };
    writeFileSync(join(directory, CHECKPOINT_PROBE_FILE), JSON.stringify({ captures: captures.entries, probe }), { mode: 0o600 });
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
