import { lstatSync, realpathSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { systemClock } from "../../src/rules/time/clock.js";

const CHECKPOINT_STALL_MS = 50;
export const CHECKPOINT_PROBE_FILE = "probe.json";
export const CHECKPOINT_PROFILE_FILE = "backend.cpuprofile";
export const CHECKPOINT_LANE_PROFILE = /^lane-([a-z]+)-\d+\.cpuprofile$/u;
const LaneReplySchema = z.object({ id: z.int(), result: z.object({ profile: z.unknown() }).optional() });
const sampleMs = 10;
const rssEverySamples = 50;

export const CheckpointProbeSchema = z.strictObject({
  pid: z.int().positive(),
  readyEpochMs: z.number().positive(),
  quitMs: z.number().nonnegative(),
  rssReadyBytes: z.int().positive(),
  rssPeakBytes: z.int().positive(),
  rssQuitBytes: z.int().positive(),
  stalls: z.array(z.strictObject({ atEpochMs: z.number().positive(), ms: z.number().positive() })),
  profileStartEpochMs: z.number().positive().optional(),
});
export type CheckpointProbe = z.infer<typeof CheckpointProbeSchema>;

export function createStallSampler(intervalMs: number, thresholdMs: number) {
  const stalls: CheckpointProbe["stalls"] = [];
  let last: number | undefined;
  return {
    stalls,
    sample(monotonicMs: number, epochMs: number) {
      const late = last === undefined ? 0 : monotonicMs - last - intervalMs;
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

function startCheckpointProbe(directory: string): void {
  const profile = checkpointProbeMode(directory) === "profiled" ? startBackendProfile(directory) : undefined;
  const send = process.send?.bind(process);
  if (send === undefined) throw new Error("checkpoint-probe-channel-required");
  const sampler = createStallSampler(sampleMs, CHECKPOINT_STALL_MS);
  let ready: { epochMs: number; rss: number } | undefined;
  let peak = 0, samples = 0, quit: { at: number; rss: number } | undefined, timer: NodeJS.Timeout | undefined;
  const markReady = () => {
    if (ready !== undefined) return;
    ready = { epochMs: systemClock.nowMs(), rss: process.memoryUsage.rss() };
    peak = ready.rss;
    timer = setInterval(() => {
      sampler.sample(systemClock.monotonicMs(), systemClock.nowMs());
      if (++samples % rssEverySamples === 0) peak = Math.max(peak, process.memoryUsage.rss());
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
      sampler.sample(systemClock.monotonicMs(), systemClock.nowMs());
      quit = { at: systemClock.monotonicMs(), rss: process.memoryUsage.rss() };
    }
    if (process.listenerCount("SIGTERM") === 1) process.exit(1);
  });
  process.on("exit", () => {
    profile?.write();
    if (ready === undefined || quit === undefined) return;
    writeFileSync(join(directory, CHECKPOINT_PROBE_FILE), JSON.stringify(CheckpointProbeSchema.parse({
      pid: process.pid, readyEpochMs: ready.epochMs, quitMs: systemClock.monotonicMs() - quit.at,
      rssReadyBytes: ready.rss, rssPeakBytes: Math.max(peak, quit.rss), rssQuitBytes: quit.rss, stalls: sampler.stalls,
      ...(profile === undefined ? {} : { profileStartEpochMs: profile.startEpochMs }),
    })), { mode: 0o600 });
  });
}

const entryPath = process.argv[1];
if (entryPath !== undefined && pathToFileURL(entryPath).href === import.meta.url) {
  try {
    const [, workspace, directory] = z.tuple([z.literal("--serve-clone"), z.string(), z.string()]).parse(process.argv.slice(2));
    startCheckpointProbe(directory);
    const { serveCloneDashboard } = await import("./clone-dashboard.js");
    await serveCloneDashboard(workspace);
  } catch (error) {
    const code = error instanceof Error && /^(?:checkpoint|bench)-(?:[a-z]+-)*[a-z]+$/u.test(error.message) ? error.message : "checkpoint-serve-failed";
    process.stderr.write(`${code}\n`);
    process.exitCode = 1;
  }
}
