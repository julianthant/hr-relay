import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";
import { PreviewRuntimeRefusedError, type PreviewRuntime } from "../../../models/config/define-runtime-isolation.js";
import { DashboardEnvironmentSchema } from "../../../models/dashboard/environment.js";
import { WireErrorSchema } from "../../../models/dashboard/primitives.js";
import { acquireRuntimeLifetimeLock } from "../../storage/admission/lifetime-lock.js";
import { startDashboardHttpServer } from "../../transports/http/http-server.js";
import type { DashboardApp } from "../../transports/http/routes/api.js";
import { mountPreviewReads } from "../composition/dashboard/preview-reads.js";
import { openPreviewStore } from "../composition/dashboard/preview-store.js";
import type { StartupCleanup } from "../composition/dashboard/runtime-contracts.js";
import { PREVIEW_FOLDER_MARKERS, previewRuntimeFromEnvironment } from "../config/launch-workspace.js";
import { useCopySigninFixtureWorkspace } from "../config/runtime-isolation.js";

async function closePreview(cleanups: StartupCleanup[]): Promise<void> {
  const failures: unknown[] = [];
  for (const close of cleanups.reverse()) {
    try { await close(); }
    catch (error) { failures.push(error); }
  }
  if (failures.length > 0) throw new AggregateError(failures, "dashboard-preview-closure-unproved");
}

export function previewClosureCode(closed: Promise<void>): Promise<number> {
  return closed.then(() => 0, () => 1);
}

async function servePreviewDashboard({ backendPort, lockPort, storeDirectory }: PreviewRuntime): Promise<() => Promise<void>> {
  const lock = await acquireRuntimeLifetimeLock(lockPort);
  const cleanups: StartupCleanup[] = [() => lock.close()];
  try {
    useCopySigninFixtureWorkspace(storeDirectory);
    const store = openPreviewStore(storeDirectory, lock, cleanups);
    const app: DashboardApp = new Hono();
    app.get("/api/v1/profile/state", c => {
      c.header("Cache-Control", "no-store");
      return c.json(store.profile);
    });
    app.get("/api/v1/environment", c => {
      c.header("Cache-Control", "no-store");
      const scenario = readFileSync(join(storeDirectory, PREVIEW_FOLDER_MARKERS.store), "utf8");
      return c.json(DashboardEnvironmentSchema.parse({ kind: "preview", scenario }));
    });
    if (store.database !== undefined) mountPreviewReads(app, store, cleanups);
    app.notFound(c => c.json(WireErrorSchema.parse({ state: "error", code: "ROUTE_NOT_FOUND",
      message: `no route serves ${c.req.method} ${c.req.path}`, retryable: false }), 404));
    const server = await startDashboardHttpServer({ app, port: backendPort });
    cleanups.push(() => server.close());
    let stopping: Promise<void> | undefined;
    return () => stopping ??= closePreview(cleanups);
  } catch (error) {
    try { await closePreview(cleanups); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "dashboard-preview-startup-closure-unproved", { cause: cleanup }); }
    throw error;
  }
}

const entryPath = process.argv[1];
if (entryPath !== undefined && pathToFileURL(entryPath).href === import.meta.url) {
  const preview = previewRuntimeFromEnvironment();
  if (preview === undefined) throw new PreviewRuntimeRefusedError("launch", "requires launch values");
  const stop = await servePreviewDashboard(preview);
  const onSignal = (): void => {
    void previewClosureCode(stop()).then(code => { process.exit(code); });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  process.send?.({ type: "hrauto-dashboard-ready" });
}
