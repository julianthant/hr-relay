import { writeSync } from "node:fs";
import { registerHooks } from "node:module";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { z } from "zod";
import { sanitizeDebugText } from "../../src/rules/redaction/redaction.js";
import { instrumentModelLaunch, notificationProbeChannel } from "./read-lanes-notification-probe.js";
import { bindG4LogPush, createG4LogProbe } from "./read-lanes-log-push.js";
import { withG4WorkerDiagnostics } from "./read-lanes-worker-diagnostics.js";
import { serveCloneDashboard } from "./clone-dashboard.js";

export const G4ProbeSchema = z.strictObject({
  stallMs: z.number().nonnegative(),
  stallSamples: z.int().positive(),
  scans: z.array(z.strictObject({ start: z.number(), end: z.number(), cached: z.boolean() })),
  scanFailures: z.int().nonnegative(),
  logPush: z.strictObject({ notes: z.int().positive(), publishMaxMs: z.number().nonnegative() }).optional(),
});

const g4Probe = Symbol.for("relay.read-lanes.g4");
type G4Probe = z.infer<typeof G4ProbeSchema>;

export function instrumentG4Host(source: string, lanes: readonly string[]) {
  const route = /input\.lanes\s*\?\?\s*\[\s*"navigation"\s*\]/u;
  if (source.split(route).length !== 2) throw new Error("read-lanes-bench-route-seam-changed");
  return instrumentModelLaunch(source.replace(route, JSON.stringify([...lanes, "model"])));
}

function withG4Routes(lanes: readonly string[], logPush: boolean, target: string) {
  const wiring = new URL("../../src/backend/app/composition/dashboard/dashboard-wiring.ts", import.meta.url).href;
  const workerProcess = new URL("worker-process-start.ts", wiring).href;
  const probe = 'globalThis[Symbol.for("relay.read-lanes.g4")]';
  const logHooks = new Map<string, (source: string) => string>(logPush ? [
    [wiring, source => bindG4LogPush(source, probe)],
    [workerProcess, withG4WorkerDiagnostics],
  ] : []);
  return registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    const instrument = logHooks.get(url);
    if (url !== target && instrument === undefined) return loaded;
    if (typeof loaded.source !== "string") throw new Error("read-lanes-g4-loader-source-refused");
    const source = loaded.source;
    if (instrument !== undefined) return { ...loaded, source: instrument(source) };
    return { ...loaded, source: instrumentG4Host(source, lanes) };
  } });
}

export function collectNotificationRefreshes(events: ReturnType<typeof notificationProbeChannel>) {
  let scans: G4Probe["scans"] = [], scanFailures = 0;
  let pending: PromiseWithResolvers<Pick<G4Probe, "scans" | "scanFailures">> | undefined;
  events.onmessage = ({ data }) => {
    if (pending === undefined) return;
    if (data === "drained") {
      pending.resolve({ scans, scanFailures });
      pending = undefined;
    } else if (data === "failed") scanFailures++;
    else scans.push(G4ProbeSchema.shape.scans.element.parse(data));
  };
  return {
    start() {
      scans = [];
      scanFailures = 0;
      pending = Promise.withResolvers();
    },
    finish() {
      if (pending === undefined) throw new Error("read-lanes-g4-probe-not-started");
      events.postMessage("drain");
      return pending.promise;
    },
  };
}

export async function serveG4(lanes: readonly string[], workspace: string, logPush: boolean, readHostUrl: string) {
  if (process.send === undefined) throw new Error("read-lanes-g4-ipc-required");
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  let measuring = false;
  const { emit, result, ...logProbe } = createG4LogProbe(() => measuring && logPush);
  Object.defineProperty(globalThis, g4Probe, { configurable: true, value: logProbe });
  const events = notificationProbeChannel();
  const probe = collectNotificationRefreshes(events);
  const hook = withG4Routes(lanes, logPush, readHostUrl);
  process.on("message", (message: unknown) => {
    if (message === "g4-start") {
      probe.start();
      measuring = true;
      histogram.reset(); histogram.enable();
      process.send?.({ type: "g4-started" });
    } else if (message === "g4-finish") {
      measuring = false;
      histogram.disable();
      const metrics = { stallMs: histogram.max / 1e6, stallSamples: histogram.count, logPush: result() };
      void probe.finish().then(refreshes => { process.send?.({ type: "g4-finished", metrics: { ...metrics, ...refreshes } }); });
    } else if (typeof message === "object" && message !== null && "type" in message && message.type === "g4-log-push") {
      void emit(message).then(reply => { process.send?.(reply); });
    }
  });
  process.channel?.unref();
  try {
    await serveCloneDashboard(workspace);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeSync(process.stderr.fd, `G4 backend failed: ${sanitizeDebugText(message)}\n`);
    throw error;
  } finally {
    histogram.disable();
    events.close();
    hook.deregister();
    Reflect.deleteProperty(globalThis, g4Probe);
    if (process.connected) process.disconnect?.();
  }
}
