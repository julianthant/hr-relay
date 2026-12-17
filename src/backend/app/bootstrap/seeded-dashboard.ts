import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";
import { SeededLaunchRefusedError, type SeededLaunch } from "../../../models/config/define-runtime-isolation.js";
import { DashboardEnvironmentSchema } from "../../../models/dashboard/environment.js";
import { WireErrorSchema } from "../../../models/dashboard/primitives.js";
import { acquireRuntimeLifetimeLock } from "../../storage/admission/lifetime-lock.js";
import { startDashboardHttpServer } from "../../transports/http/http-server.js";
import type { DashboardApp } from "../../transports/http/routes/api.js";
import { mountSeededReads } from "../composition/dashboard/seeded-reads.js";
import { openSeededStore } from "../composition/dashboard/seeded-store.js";
import type { StartupCleanup } from "../composition/dashboard/runtime-contracts.js";
import { SEEDED_FOLDER_MARKERS, seededLaunchFromEnvironment, validateSeededStoreDirectory } from "../config/launch-workspace.js";
import { runtimeProfile, useCopySigninFixtureWorkspace } from "../config/runtime-isolation.js";

async function closeSeeded(cleanups: StartupCleanup[]): Promise<void> {
  const failures: unknown[] = [];
  for (const close of cleanups.reverse()) {
    try { await close(); }
    catch (error) { failures.push(error); }
  }
  if (failures.length > 0) throw new AggregateError(failures, "dashboard-seeded-closure-unproved");
}

export function seededClosureCode(closed: Promise<void>): Promise<number> {
  return closed.then(() => 0, () => 1);
}

async function serveSeededDashboard({ backendPort, lockPort, storeDirectory }: Omit<SeededLaunch, "frontendPort">) {
  const lock = await acquireRuntimeLifetimeLock(lockPort);
  const cleanups: StartupCleanup[] = [() => lock.close()];
  try {
    useCopySigninFixtureWorkspace(storeDirectory);
    const store = openSeededStore(storeDirectory, lock, cleanups);
    const app: DashboardApp = new Hono();
    app.get("/api/v1/profile/state", c => {
      c.header("Cache-Control", "no-store");
      return c.json(store.profile);
    });
    app.get("/api/v1/environment", c => {
      c.header("Cache-Control", "no-store");
      const scenario = readFileSync(join(storeDirectory, SEEDED_FOLDER_MARKERS.store), "utf8");
      return c.json(DashboardEnvironmentSchema.parse({ kind: "installed", profile: runtimeProfile, scenario }));
    });
    if (store.database !== undefined) mountSeededReads(app, store, cleanups);
    app.notFound(c => c.json(WireErrorSchema.parse({ state: "error", code: "ROUTE_NOT_FOUND",
      message: `no route serves ${c.req.method} ${c.req.path}`, retryable: false }), 404));
    const server = await startDashboardHttpServer({ app, port: backendPort });
    cleanups.push(() => server.close());
    let stopping: Promise<void> | undefined;
    return { backendPort: server.port, lockPort: lock.port, stop: () => stopping ??= closeSeeded(cleanups) };
  } catch (error) {
    try { await closeSeeded(cleanups); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "dashboard-seeded-startup-closure-unproved", { cause: cleanup }); }
    throw error;
  }
}

function handleShutdown(stop: () => Promise<void>): () => void {
  const onSignal = (): void => {
    void seededClosureCode(stop()).then(code => { process.exit(code); });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  return onSignal;
}

export async function runEphemeralSeeded(storeDirectory: string): Promise<void> {
  validateSeededStoreDirectory(storeDirectory);
  const { backendPort, lockPort, stop } = await serveSeededDashboard({ backendPort: 0, lockPort: 0, storeDirectory });
  const shutdown = handleShutdown(stop);
  if (!process.connected) return shutdown();
  process.once("disconnect", shutdown);
  process.on("message", (message: unknown) => { if (message === "stop") shutdown(); });
  process.send?.({ type: "hrauto-dashboard-ready", backendPort, lockPort });
}

const entryPath = process.argv[1];
if (entryPath !== undefined && pathToFileURL(entryPath).href === import.meta.url) {
  const seeded = seededLaunchFromEnvironment();
  if (seeded === undefined) throw new SeededLaunchRefusedError("launch", "requires launch values");
  const { stop } = await serveSeededDashboard(seeded);
  handleShutdown(stop);
  process.send?.({ type: "hrauto-dashboard-ready" });
}
