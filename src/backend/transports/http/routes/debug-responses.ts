import { randomUUID } from "node:crypto";
import { debugFailureOutcomes } from "../../../../models/events/debug-report.js";
import type { DashboardApp } from "./api-types.js";
import { wireError } from "./failure-status.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { ReadLaneReadError } from "../../../storage/sqlite/dashboard-read-protocol.js";
import { DashboardClientDisconnectedError } from "../http-server.js";

interface RequestDiagnostics { correlationId: string; emit?: (correlationId: string) => Promise<void> }

const requests = new WeakMap<Request, RequestDiagnostics>();
export function afterRequestOutcome(request: Request, emit: (correlationId: string) => Promise<void>): void {
  const diagnostics = requests.get(request);
  if (diagnostics === undefined) throw new Error("request-diagnostics-unavailable");
  diagnostics.emit = emit;
}

export function registerDebugResponses(app: DashboardApp, writer: { emit(input: unknown): unknown }): void {
  app.use("*", async (c, next) => {
    const diagnostics: RequestDiagnostics = { correlationId: randomUUID() };
    requests.set(c.req.raw, diagnostics);
    await next();
    if (c.res.ok && c.res.headers.has("content-disposition")) return;
    const outcome = async (): Promise<void> => {
      if (c.req.raw.signal.reason instanceof DashboardClientDisconnectedError) {
        await writer.emit({ category: "http", phase: "failed", area: "request", code: "INTERNAL_FAILURE", reason: "request-disconnected",
          correlationId: diagnostics.correlationId, method: c.req.method, route: c.req.routePath });
        return;
      }
      if (c.res.ok && c.req.method === "GET" && c.req.routePath !== "/api/v1/preflight") return;
      let body: unknown;
      try {
        if (c.res.headers.get("content-type")?.startsWith("application/json")) body = await c.res.clone().json();
      } catch (error) {
        const context = { category: "http", phase: "failed", area: "request", correlationId: diagnostics.correlationId,
          method: c.req.method, route: c.req.routePath, status: c.res.status };
        await writer.emit({ ...context, code: "DASHBOARD_READ_FAILED", reason: "response-json-invalid" });
        await writer.emit({ ...context, code: ReadLaneReadError.causeCode(error, "SCHEMA_INVALID"), reason: "response-json-invalid-cause" });
        return;
      }
      const failures = debugFailureOutcomes(body, c.res.status, c.req.method === "GET" ? c.req.routePath : undefined);
      await Promise.all(failures.map(failure => writer.emit({ category: "http", phase: "failed", area: "request",
        ...failure, correlationId: failure.correlationId ?? diagnostics.correlationId, method: c.req.method, route: c.req.routePath, status: c.res.status })));
    };
    try {
      await outcome();
      await diagnostics.emit?.(diagnostics.correlationId);
    } catch {
      c.res = c.json(wireError("LOGGING_UNAVAILABLE", ERROR_CATALOG.LOGGING_UNAVAILABLE.text, false), 500);
    }
  });
}
