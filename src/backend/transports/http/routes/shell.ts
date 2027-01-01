import { OperatorXlsxExportRequestSchema } from "../../../../models/dashboard/xlsx-export.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { wireError } from "./failure-status.js";
import { sha256Hex } from "../../../../rules/validation/sha256.js";
import { SectionUnavailableError } from "../../../runs/commands/refusals.js";
import { registerShellEventRoute, registerShellReadRoutes } from "./shell-reads.js";

import { registerDailyRecordsRoute } from "./daily-records.js";
import type { DashboardApp } from "./api-types.js";
import type { ShellRouteDeps } from "./shell-types.js";

export function registerShellRoutes(app: DashboardApp, deps: ShellRouteDeps): void {
  app.get("/api/v1/application-lifecycle", async c => {
    if (deps.applicationLifecycle === undefined) throw new SectionUnavailableError("Application lifecycle is unavailable");
    const { snapshot, quitCheck } = deps.applicationLifecycle;
    try { return c.json(await (c.req.query("quit") === "1" ? quitCheck : snapshot)(c.req.raw.signal)); }
    catch (error) {
      if (!(error instanceof Error) || error.name !== "DashboardReadModelError"
        || !("code" in error) || error.code !== "DASHBOARD_READ_MODEL_UNAVAILABLE") throw error;
      return c.json(wireError(error.code, ERROR_CATALOG[error.code].text, true), 500);
    }
  });
  registerShellReadRoutes(app, deps);
  registerDailyRecordsRoute(app, deps.dailyRecords);

  app.post("/api/v1/exports/search", async c=>{
    if(deps.searchMetadataExports===undefined)throw new SectionUnavailableError("search metadata export is unavailable");
    return deps.searchMetadataExports.export(await c.req.json(), c.req.raw.signal);
  });

  app.post("/api/v1/exports/xlsx", async (c) => {
    if (deps.xlsxExports === undefined) {
      throw new SectionUnavailableError("operator XLSX export is unavailable: no export authority is composed");
    }
    const request = OperatorXlsxExportRequestSchema.parse(await c.req.json());
    const download = await deps.xlsxExports.export(c.get("requestActorId"), request);
    return new Response(Uint8Array.from(download.bytes), {
      status: 200,
      headers: {
        "content-type": download.mediaType,
        "content-disposition": download.contentDisposition,
        "content-length": String(download.bytes.byteLength),
        etag: `"${download.evidence.download.sha256}"`,
        "x-operator-export-id": download.evidence.exportId,
        "x-selection-digest":sha256Hex(request.selection.kind==="search"?request.selection.snapshot.token:request.selection.snapshotToken),
        "cache-control": "no-store",
      },
    });
  });

  registerShellEventRoute(app, deps);
}
