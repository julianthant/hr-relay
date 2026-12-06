import { PreflightSelectionSchema } from "../../../../models/preflight/preflight-contract.js";
import type { DashboardApp } from "./api-types.js";
import type { SettingsPreflightRouteDeps } from "./settings-preflight-types.js";

export function registerPreflightReadRoutes(app: DashboardApp, deps: { preflight: Pick<SettingsPreflightRouteDeps["preflight"], "read"> }): void {
  app.get("/api/v1/preflight", c => {
    const raw = c.req.query("selection");
    const selection = raw === undefined ? undefined : PreflightSelectionSchema.parse(JSON.parse(raw) as unknown);
    return c.json(deps.preflight.read?.(selection) ?? { state: "unavailable", code: "PREFLIGHT_READ_FAILED", reason: "Preflight report reader is unavailable." });
  });
}
