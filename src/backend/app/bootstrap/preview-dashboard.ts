import { mkdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";
import { PreviewRuntimeRefusedError, type PreviewRuntime } from "../../../models/config/define-runtime-isolation.js";
import { WireErrorSchema } from "../../../models/dashboard/primitives.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { PublicProfileStateSchema } from "../../../models/profiles/public-profile.js";
import { acquireRuntimeLifetimeLock } from "../../storage/admission/lifetime-lock.js";
import { startDashboardHttpServer } from "../../transports/http/http-server.js";
import type { DashboardApp } from "../../transports/http/routes/api.js";
import { previewRuntimeFromEnvironment } from "../config/runtime-isolation.js";

/** The module a preview launcher starts as the backend process. */
export const PREVIEW_DASHBOARD_ENTRY = import.meta.url;

function wireError(code: string, message: string) {
  return WireErrorSchema.parse({ state: "error", code, message, retryable: false });
}

// The preview's whole backend. It mounts no route that reaches a credential, a browser or a worker.
function previewApp(): DashboardApp {
  const app: DashboardApp = new Hono();
  app.get("/api/v1/profile/state", c => c.json(PublicProfileStateSchema.parse({ state: "signed-out", signUpRequired: true })));
  app.post("/api/v1/start-plans", c => c.json(wireError("PREFLIGHT_BLOCKED", ERROR_CATALOG.PREFLIGHT_BLOCKED.text), 409));
  app.notFound(c => c.json(wireError("ROUTE_NOT_FOUND", `no route serves ${c.req.method} ${c.req.path}`), 404));
  return app;
}

/** Serves one preview on its launch ports and returns its stop. One store serves one preview at a time. */
export async function servePreviewDashboard({ backendPort, lockPort, storeDirectory }: PreviewRuntime): Promise<() => Promise<void>> {
  const claim = join(storeDirectory, ".preview-running");
  try { mkdirSync(claim, { mode: 0o700 }); }
  catch (cause) { throw new PreviewRuntimeRefusedError("storeDirectory", "requires a store no other preview is serving", { cause }); }
  try {
    const lock = await acquireRuntimeLifetimeLock(lockPort);
    try {
      const server = await startDashboardHttpServer({ app: previewApp(), port: backendPort });
      return async () => {
        try { await server.close(); }
        finally {
          try { await lock.close(); }
          finally { rmdirSync(claim); }
        }
      };
    } catch (error) {
      await lock.close();
      throw error;
    }
  } catch (error) {
    rmdirSync(claim);
    throw error;
  }
}

const entryPath = process.argv[1];
if (entryPath !== undefined && pathToFileURL(entryPath).href === PREVIEW_DASHBOARD_ENTRY) {
  const preview = previewRuntimeFromEnvironment();
  if (preview === undefined) throw new PreviewRuntimeRefusedError("launch", "requires launch values");
  const stop = await servePreviewDashboard(preview);
  const onSignal = (): void => {
    // The launcher's channel keeps a stopped preview alive, so exit once closure is proved; a failed closure exits non-zero.
    void stop().then(() => process.exit(0));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  process.send?.({ type: "hrauto-dashboard-ready" });
}
