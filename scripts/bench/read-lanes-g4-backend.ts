import { writeSync } from "node:fs";
import { registerHooks } from "node:module";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { z } from "zod";
import { sanitizeDebugText } from "../../src/rules/redaction/redaction.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { bindG4LogPush, createG4LogProbe } from "./read-lanes-log-push.js";
import { withG4WorkerDiagnostics } from "./read-lanes-worker-diagnostics.js";

export const G4ProbeSchema = z.strictObject({
  stallMs: z.number().nonnegative(),
  stallSamples: z.int().positive(),
  scans: z.array(z.strictObject({ start: z.number(), end: z.number(), cached: z.boolean() })),
  scanFailures: z.int().nonnegative(),
  logPush: z.strictObject({ notes: z.int().positive(), publishMaxMs: z.number().nonnegative() }).optional(),
});

const g4Probe = Symbol.for("relay.read-lanes.g4");
type G4Probe = z.infer<typeof G4ProbeSchema>;

function withG4Routes(lanes: readonly string[], logPush: boolean) {
  const target = new URL("../../src/backend/storage/sqlite/dashboard-read-host.ts", import.meta.url).href;
  const cli = new URL("../../src/cli.ts", import.meta.url).href;
  const wiring = new URL("../../src/backend/app/composition/dashboard/dashboard-wiring.ts", import.meta.url).href;
  const workerProcess = new URL("worker-process.ts", wiring).href;
  const probe = 'globalThis[Symbol.for("relay.read-lanes.g4")]';
  const logHooks = new Map<string, (source: string) => string>(logPush ? [
    [wiring, source => bindG4LogPush(source, probe)],
    [workerProcess, withG4WorkerDiagnostics],
  ] : []);
  return registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    const instrument = logHooks.get(url);
    if (url !== target && url !== cli && instrument === undefined) return loaded;
    if (typeof loaded.source !== "string") throw new Error("read-lanes-g4-loader-source-refused");
    const source = loaded.source;
    if (instrument !== undefined) return { ...loaded, source: instrument(source) };
    if (url === cli) {
      // Finish the clone's normal quit backup with its own lifecycle lock, before the harness deletes it.
      const backup = /shutdownBackup:\s*detachedShutdownBackup\(productionWorkerLaunch\(REPOSITORY_ROOT,\s*(?:undefined|void 0),\s*options\.frontend\s*===\s*"vite-dev"\)\)/u;
      const backupImport = /\bimport\s*\{\s*detachedShutdownBackup(?=\s*\})/u;
      if (source.split(backup).length !== 2 || source.split(backupImport).length !== 2) throw new Error("read-lanes-g4-shutdown-seam-changed");
      return { ...loaded, source: source.replace(backupImport, "import { backupRegisteredPeopleAtCleanShutdown")
        .replace(backup, "shutdownBackup: backupRegisteredPeopleAtCleanShutdown") };
    }
    const route = /input\.lanes\s*\?\?\s*\[\s*"navigation"\s*\]/u;
    if (source.split(route).length !== 2) throw new Error("read-lanes-bench-route-seam-changed");
    const routed = lanes.length === 1 ? source : source.replace(route, `input.lanes ?? ${JSON.stringify(lanes)}`);
    const notify = "else lane.held.push(request);";
    const key = /key:\s*canonicalJsonStringify\(\{\s*lane:\s*lane\.name,\s*read:\s*registered\.id,\s*args:\s*parsed\s*\}\)/u;
    if (routed.split(notify).length !== 2 || routed.split(key).length !== 2) {
      throw new Error("read-lanes-g4-probe-seam-changed");
    }
    return { ...loaded, source: routed
      .replace(notify, `${notify}\nif (registered.name === "notification-source-scan") ${probe}?.observe(request.settle.promise);`)
      .replace(key, found => `${found} + (registered.name === "notification-source-scan" ? ${probe}?.scanKey() ?? "" : "")`) };
  } });
}

export async function serveG4(lanes: readonly string[], workspace: string, logPush: boolean) {
  if (process.send === undefined) throw new Error("read-lanes-g4-ipc-required");
  const { Entry } = await import("@napi-rs/keyring");
  const refuse = (): never => { throw new Error("read-lanes-g4-keychain-write-refused"); };
  Entry.prototype.setPassword = refuse;
  Entry.prototype.deletePassword = refuse;
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  let scans: G4Probe["scans"] = [], scanFailures = 0, measuring = false, scanNumber = 0;
  const { emit, result, ...logProbe } = createG4LogProbe(() => measuring && logPush);
  Object.defineProperty(globalThis, g4Probe, { configurable: true, value: {
    ...logProbe,
    // The real poll drives a full scan during contention while baseline polls keep their normal cache key.
    scanKey: () => measuring ? `:g4:${String(++scanNumber)}` : "",
    observe(reply: Promise<{ cached: boolean }>) {
      if (!measuring) return;
      const start = systemClock.nowMs();
      void reply.then(({ cached }) => scans.push({ start, end: systemClock.nowMs(), cached }), () => { scanFailures++; });
    },
  } });
  const hook = withG4Routes(lanes, logPush);
  process.on("message", (message: unknown) => {
    if (message === "g4-start") {
      scans = []; scanFailures = 0; measuring = true;
      histogram.reset(); histogram.enable();
      process.send?.({ type: "g4-started" });
    } else if (message === "g4-finish") {
      measuring = false;
      histogram.disable();
      process.send?.({ type: "g4-finished", metrics: { stallMs: histogram.max / 1e6, stallSamples: histogram.count, scans, scanFailures, logPush: result() } });
    } else if (typeof message === "object" && message !== null && "type" in message && message.type === "g4-log-push") {
      void emit(message).then(reply => { process.send?.(reply); });
    }
  });
  process.channel?.unref();
  try {
    const { applicationDataWorkspace } = await import("../../src/backend/app/config/runtime-isolation.js");
    if (applicationDataWorkspace() !== workspace) throw new Error("read-lanes-g4-clone-binding-unproved");
    const { runSecureEnvironmentEntrypoint } = await import("../dev/secure-env-bootstrap.js");
    await runSecureEnvironmentEntrypoint(["cli", "dashboard", "--prod"]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeSync(process.stderr.fd, `G4 backend failed: ${sanitizeDebugText(message)}\n`);
    throw error;
  } finally {
    histogram.disable();
    hook.deregister();
    Reflect.deleteProperty(globalThis, g4Probe);
    if (process.connected) process.disconnect?.();
  }
}
