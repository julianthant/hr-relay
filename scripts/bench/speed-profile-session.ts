import type { ChildProcess } from "./profile-launch.js";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { BenchBrowserSession } from "./clone-browser.js";
import { probe } from "./idle-three-tab.js";
import { finishG4Probe } from "./read-lanes.js";
import type { G4LogRunSchema } from "./read-lanes-log-push.js";
import { SpeedProbeSchema } from "./speed-profile-backend.js";
import type { Metric } from "./speed-profile-report.js";

export type Samples = Partial<Record<Metric, number[]>>;
type LogReceive = Parameters<typeof finishG4Probe>[0];
type ProbeReceive = (type: string, send?: Parameters<LogReceive>[1] | "speed-day") => Promise<unknown>;
type LogRun = z.infer<typeof G4LogRunSchema>;

async function idleWindow(directory: string, signal: AbortSignal, samples: Samples) {
  const path = join(directory, "idle.sock");
  if (await probe(path, "start", signal) !== "started") throw new Error("speed-profile-idle-refused");
  await delay(600_010, undefined, { signal });
  const result = z.object({ elapsedMs: z.number().min(600_000), threadCpuMicros: z.number().nonnegative(),
    stalls: z.object({ longestMs: z.number().nonnegative() }) }).parse(JSON.parse(await probe(path, "finish", signal)));
  samples["idle-cpu"] = [result.threadCpuMicros / (result.elapsedMs * 10)];
  samples["idle-stall"] = [result.stalls.longestMs];
}

function probeReceive(child: ChildProcess, signal: AbortSignal): ProbeReceive {
  return (type, send) => new Promise((resolve, reject) => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const cleanup = () => {
      child.off("message", reply);
      deadline.removeEventListener("abort", abort);
    };
    const abort = () => {
      cleanup();
      reject(new Error(send === "speed-day" ? "speed-profile-day-timeout" : "speed-profile-log-timeout"));
    };
    const reply = (message: unknown) => {
      if (typeof message !== "object" || message === null || !("type" in message) || message.type !== type) return;
      cleanup();
      resolve(message);
    };
    deadline.throwIfAborted();
    child.on("message", reply);
    deadline.addEventListener("abort", abort);
    if (send !== undefined) child.send(send);
  });
}

export class SpeedSession {
  private directory = "";
  private appReady?: number;
  private receive?: ProbeReceive;
  constructor(private readonly samples: Samples, private readonly input: { metrics?: readonly Metric[]; idle: boolean; day: boolean; entry: boolean; run?: LogRun }) {}

  prepare(directory: string) {
    this.directory = directory;
    writeFileSync(join(directory, "speed-mode"), "");
    if (this.input.idle) writeFileSync(join(directory, "idle-mode"), "");
  }

  async connected(child: ChildProcess, signal: AbortSignal) {
    await this.connectedToProbe(probeReceive(child, signal), signal);
  }

  async connectedToProbe(receive: ProbeReceive, signal: AbortSignal) {
    this.receive = receive;
    if (this.input.idle) await idleWindow(this.directory, signal, this.samples);
  }

  visible(at: number) { this.appReady = at; }

  async beforeWalk({ page, origin }: BenchBrowserSession) {
    if (!this.input.entry) return;
    const manifest = z.object({ "index.html": z.object({ file: z.string() }) }).parse(JSON.parse(readFileSync("dist/dashboard/.vite/manifest.json", "utf8")));
    await page.route(new URL(manifest["index.html"].file, origin).href, async route => {
      const response = await route.fetch({ maxRedirects: 0 });
      if (!response.ok()) throw new Error("speed-profile-entry-fetch-failed");
      const body = `performance.mark("relay-entry-start");\n${await response.text()}\nperformance.measure("relay-entry","relay-entry-start");`;
      await route.fulfill({ response, body });
    });
  }

  async afterQueue() {
    if (!this.input.day) return;
    if (!this.receive) throw new Error("speed-profile-day-session-missing");
    await this.receive("speed-day-ready", "speed-day");
  }

  async afterWalk({ page, sessionToken }: BenchBrowserSession) {
    if (this.input.entry) {
      const ms = await page.evaluate(() => performance.getEntriesByName("relay-entry", "measure")[0]?.duration);
      (this.samples["entry-evaluation"] ??= []).push(z.number().nonnegative().parse(ms));
    }
    if (this.input.run === undefined) return;
    if (this.receive === undefined || !sessionToken) throw new Error("speed-profile-log-session-missing");
    await this.receive("g4-started", "g4-start");
    const result = await finishG4Probe(this.receive, { page, session: sessionToken, run: this.input.run });
    if (result.logPush === undefined) throw new Error("speed-profile-log-receipt-missing");
    (this.samples["log-delivery"] ??= []).push(result.logPush.deliveryMs);
    (this.samples["log-publication"] ??= []).push(result.logPush.publishMaxMs);
  }

  collect(directory: string, launchEpochMs: number) {
    if (this.appReady !== undefined) (this.samples["app-ready"] ??= []).push(this.appReady - launchEpochMs);
    const result = SpeedProbeSchema.parse(JSON.parse(readFileSync(join(directory, "speed.json"), "utf8")));
    if (this.input.metrics?.includes("authority-open") && !result.authority.length) throw new Error("FAIL authority-open sample missing");
    if (this.input.metrics?.includes("list-turn") && !result.turns.length) throw new Error("FAIL list-turn sample missing");
    (this.samples["warm-start"] ??= []).push(result.listening - launchEpochMs);
    (this.samples["authority-open"] ??= []).push(...result.authority);
    (this.samples["list-turn"] ??= []).push(...result.turns);
    if (result.snapshot !== undefined) (this.samples["day-snapshot"] ??= []).push(result.snapshot);
  }
}
