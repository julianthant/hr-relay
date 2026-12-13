import { existsSync, writeFileSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { join } from "node:path";
import { z } from "zod";
import { systemClock } from "../../src/rules/time/clock.js";
import { serveBackendProbe } from "./idle-three-tab.js";
import { createG4LogProbe } from "./read-lanes-log-push.js";

export const SpeedProbeSchema = z.strictObject({
  listening: z.number().positive(), authority: z.array(z.number().nonnegative()), turns: z.array(z.number().nonnegative()),
  snapshot: z.number().nonnegative().optional(),
});

type DayFrame = { type: string; monthCountsPending?: boolean; monthCountResult?: { state: string } };

export function firstDayProbe() {
  const completed = Promise.withResolvers<void>();
  let requested = false, snapshot: number | undefined;
  const request = (at: number) => {
    if (requested) return undefined;
    requested = true;
    let framed: number | undefined;
    return (envelope: DayFrame, now: number) => {
      if (snapshot !== undefined) return;
      if (envelope.type === "snapshot" && framed === undefined) {
        if (!envelope.monthCountsPending) throw new Error("speed-profile-month-counts-not-deferred");
        framed = now - at;
      }
      if (envelope.monthCountResult === undefined) return;
      if (framed === undefined || envelope.monthCountResult.state !== "available") throw new Error("speed-profile-month-counts-order");
      snapshot = framed;
      completed.resolve();
    };
  };
  return { request, completed: completed.promise, sample: () => snapshot };
}

export function startSpeedProbe(directory: string) {
  if (existsSync(join(directory, "idle-mode"))) serveBackendProbe(join(directory, "idle.sock"), 20, start => process.cpuUsage(start));
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  const log = createG4LogProbe(() => true);
  const authority: number[] = [], turns: number[] = [];
  const day = firstDayProbe();
  let listening: number | undefined, ready = false;
  const record = (name: string, value: number) => {
    if (name === "authority-open") authority.push(value);
    else if (ready) turns.push(value);
  };
  Object.defineProperty(globalThis, "relaySpeed", { value: {
    ...log,
    listening() { listening = systemClock.nowMs(); },
    time<T>(name: string, read: () => T) {
      const start = systemClock.monotonicMs(), result = read();
      record(name, systemClock.monotonicMs() - start);
      return result;
    },
    cpu(name: string, start: NodeJS.CpuUsage) {
      const used = process.threadCpuUsage(start);
      record(name, (used.user + used.system) / 1000);
    },
    request: day.request,
  } });
  receiveProbeRequests(log, histogram, day.completed);
  process.on("exit", () => {
    writeFileSync(join(directory, "speed.json"), JSON.stringify({ listening, authority, turns, snapshot: day.sample() }), { mode: 0o600, flag: "wx" });
  });
  return () => { ready = true; };
}

function receiveProbeRequests(log: ReturnType<typeof createG4LogProbe>, histogram: ReturnType<typeof monitorEventLoopDelay>, day: Promise<void>) {
  process.on("message", (message: unknown) => {
    if (message === "speed-day") {
      void day.then(() => { process.send?.({ type: "speed-day-ready" }); });
    } else if (message === "g4-start") {
      histogram.enable();
      process.send?.({ type: "g4-started" });
    } else if (message === "g4-finish") {
      histogram.disable();
      process.send?.({ type: "g4-finished", metrics: { stallMs: histogram.max / 1e6, stallSamples: histogram.count,
        scans: [], scanFailures: 0, logPush: log.result() } });
    }
    if (typeof message === "object" && message !== null && "type" in message && message.type === "g4-log-push")
      void log.emit(message).then(reply => { process.send?.(reply); });
  });
  process.channel?.unref();
}
