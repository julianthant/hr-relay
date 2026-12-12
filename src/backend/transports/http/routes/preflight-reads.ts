import { z } from "zod";
import { rawRouteQuery } from "./request-parameters.js";
import { PreflightSelectionSchema } from "../../../../models/preflight/preflight-contract.js";
import type { DashboardApp } from "./api-types.js";
import type { SettingsPreflightRouteDeps } from "./settings-preflight-types.js";

const PreflightQuerySchema = z.strictObject({
  selection: z.string().transform((raw, context) => {
    try { return JSON.parse(raw) as unknown; }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      context.addIssue({ code: "custom", message: "Selection must be valid JSON." });
      return z.NEVER;
    }
  }).pipe(PreflightSelectionSchema).optional(),
});

export function registerPreflightReadRoutes(app: DashboardApp, deps: { preflight: Pick<SettingsPreflightRouteDeps["preflight"], "read"> }): void {
  app.get("/api/v1/preflight", c => {
    const { selection } = PreflightQuerySchema.parse(rawRouteQuery(c.req.url));
    return c.json(deps.preflight.read?.(selection) ?? { state: "unavailable", code: "PREFLIGHT_READ_FAILED", reason: "Preflight report reader is unavailable." });
  });
}
