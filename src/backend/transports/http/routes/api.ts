import { afterRequestOutcome, registerDebugResponses } from "./debug-responses.js";
import type { DashboardApp, DashboardAppDeps } from "./api-types.js";
export type { DashboardApp, DashboardAppDeps } from "./api-types.js";
import { registerDashboardFeatures } from "./dashboard-features.js";
import { withEmergencyTimelineWriter } from "../../../logs/emergency-faults.js";
import { createDebugEventWriter, type DebugEventEmitter } from "../../../logs/debug-events.js";
import { serializeTokenedErrorCauses } from "../../../../models/failures/error-origins.js";
import { ReadLaneReadError } from "../../../storage/sqlite/dashboard-read-host.js";
import { ERROR_CATALOG, ErrorCatalogCodeSchema } from "../../../../models/failures/error-catalog.js";
import { dashboardReportAccepted, DashboardErrorReportSchema } from "../../../../models/events/debug-report.js";
import { Hono, type Context } from "hono";

import { staticBundleHandler } from "../static-bundle.js";
import { operatorMutationIngressGuard, operatorOpaqueIngressGuard } from "./operator-mutation-ingress.js";
import { type RequestIdentityCheckpoint } from "../request-identity.js";
import { failureStatus, wireError } from "./failure-status.js";
import { preflightRunnerTimeout } from "../../../../models/preflight/preflight.js";
import { readBoundedUpload } from "./bounded-upload.js";

const debugReportCauseTokens = new Set([
  "debug-event-size-exceeded",
  "debug-identity-contains-credential-material",
  "debug-report-identity-conflict",
  "timeline-diagnostic-cap-exceeded",
  "timeline-event-owner-mismatch",
  "timeline-event-owner-missing",
]);

function genericReadFailure(method: string, code: unknown, disconnected: boolean): boolean {
  return (method === "GET" || method === "HEAD") && !disconnected && (code === "DASHBOARD_READ_FAILED" || code === "INTERNAL_FAILURE");
}

const approvedRowCode = (code: string): boolean => code === "INTERNAL_FAILURE" || code === "SCHEMA_INVALID" || ErrorCatalogCodeSchema.safeParse(code).success;

function requestRowCode({ code, reason }: ReturnType<typeof serializeTokenedErrorCauses>[number]): string {
  if (code !== "INTERNAL_FAILURE" && approvedRowCode(code)) return code;
  if (reason !== "cause-unavailable") return reason;
  return code === "ERR_SQLITE_ERROR" ? code : "INTERNAL_FAILURE";
}

function debugReportRowCode({ code }: ReturnType<typeof serializeTokenedErrorCauses>[number]): string {
  return approvedRowCode(code) ? code : "INTERNAL_FAILURE";
}

function requestErrors(debugEvents: DebugEventEmitter): Parameters<DashboardApp["onError"]>[0] {
  return (error, c) => {
    const { status, body } = failureStatus(error);
    if (status >= 500) {
      try {
        const causes = serializeTokenedErrorCauses(error);
        const disconnected = causes.some(cause => cause.reason === "request-disconnected");
        const debugReportFailed = c.req.method === "POST" && c.req.path === "/api/v1/debug/errors";
        const readCode = genericReadFailure(c.req.method, body.code, disconnected) ? ReadLaneReadError.causeCode(error) : undefined;
        const rowCode = debugReportFailed ? debugReportRowCode : requestRowCode;
        const detail = ReadLaneReadError.causeDetail(error);
        afterRequestOutcome(c.req.raw, async correlationId => {
          await Promise.all(causes.map((cause, index) => {
            const reportCause = cause.token !== undefined && debugReportCauseTokens.has(cause.token) ? cause.token : cause.reason;
            const reason = debugReportFailed ? reportCause : "request-cause";
            return debugEvents.emit({ category: "http", phase: "failed", correlationId, area: "request", reason,
              ...(debugReportFailed ? { method: "POST", route: "/api/v1/debug/errors" } : {}),
              ...(disconnected ? {} : { status }), code: readCode ?? rowCode(cause), message: index > 0 || detail === undefined ? cause.name : `${cause.name}; ${detail}`, stack: cause.stack });
          }));
        });
      } catch {
        return c.json(wireError("LOGGING_UNAVAILABLE", ERROR_CATALOG.LOGGING_UNAVAILABLE.text, false), 500);
      }
    }
    const timeout = preflightRunnerTimeout(error);
    if (timeout !== undefined) {
      afterRequestOutcome(c.req.raw, async correlationId => {
        await debugEvents.emit({ category: "http", phase: "failed", correlationId, area: "request", reason: "preflight-timeout",
          code: "PREFLIGHT_TIMEOUT", status, message: timeout.message });
      });
    }
    return c.json(body, status);
  };
}

function debugReportHandler(deps: DashboardAppDeps, debugEvents: DebugEventEmitter, debugReportRunReader: DashboardAppDeps["debugReportRunReader"]) {
  let reportWindow = 0, reportCount = 0;
  return async (c: Context) => {
    const now = deps.bootstrap.clock.nowMs();
    if (now - reportWindow >= 60_000) { reportWindow = now; reportCount = 0; }
    if (++reportCount > 30) return c.json(wireError("DEBUG_REPORT_RATE_LIMIT", "Too many dashboard error reports; retry in one minute.", true), 429);
    const bytes = await readBoundedUpload(c.req.raw.body, 64 * 1024);
    if (bytes === undefined) return c.json(wireError("DEBUG_REPORT_SIZE_LIMIT", "Dashboard error reports are limited to 64 KiB.", false), 413);
    let input: unknown;
    try { input = JSON.parse(new TextDecoder().decode(bytes)); }
    catch { return c.json(wireError("DEBUG_REPORT_INVALID", "Dashboard error report must be valid JSON.", false), 400); }
    const parsed = DashboardErrorReportSchema.safeParse(input);
    if (!parsed.success || !dashboardReportAccepted(parsed.data)) return c.json(wireError("DEBUG_REPORT_INVALID", "Dashboard error report fields are invalid.", false), 400);
    const report = parsed.data;
    if (report.runId !== undefined && debugReportRunReader === undefined) throw new Error("TRUST_RUN_READER_NOT_CONFIGURED");
    const existence = report.runId === undefined ? undefined : debugReportRunReader?.read(report.runId);
    const run = existence?.state === "present" ? existence.run : undefined;
    await debugEvents.emit({ category: "client", phase: "failed", correlationId: report.reportId,
      area: "dashboard", reason: report.reason, status: report.status,
      route: report.route, surface: report.surface, release: report.release, code: report.code, message: report.message, stack: report.stack },
      run === undefined ? { kind: "client", clientId: report.clientId } : { kind: "run", runId: run.envelope.runId }, run?.envelope.workflow);
    return c.json({ state: "recorded", reportId: report.reportId }, 201);
  };
}

export function createDashboardApp(deps: DashboardAppDeps): DashboardApp {
  const app = new Hono<{ Variables: { requestActorId: ReturnType<RequestIdentityCheckpoint["identify"]> } }>();
  const debugEvents = deps.debugEvents ?? createDebugEventWriter({ repository: withEmergencyTimelineWriter(deps.runDetail.timeline, { stateRoot: deps.runDetail.stateRoot, clock: deps.bootstrap.clock, build: deps.bootstrap.appVersion }), clock: deps.bootstrap.clock, build: deps.bootstrap.appVersion });
  const debugReportRunReader = deps.debugReportRunReader ?? deps.runDetail.runReader;
  registerDebugResponses(app, debugEvents);
  app.onError(requestErrors(debugEvents));
  app.use("*", async (c, next) => {
    c.set("requestActorId", deps.requestIdentity.identify(c.req.raw));
    return next();
  });

  app.use("/api/v1/debug/errors", operatorMutationIngressGuard);
  app.use("/api/v1/commands", operatorMutationIngressGuard);
  app.use("/api/v1/commands/bulk", operatorMutationIngressGuard);
  app.use("/api/v1/settings/path-picker", operatorMutationIngressGuard);
  app.use("/api/v1/settings/chatgpt-account/sign-in", operatorMutationIngressGuard);
  app.use("/api/v1/settings/chatgpt-account/sign-in/:attemptId/cancel", operatorMutationIngressGuard);
  app.use("/api/v1/exports/xlsx", operatorMutationIngressGuard);
  app.use("/api/v1/exports/search", operatorMutationIngressGuard);
  app.use("/api/v1/start-plans", operatorMutationIngressGuard);
  app.use("/api/v1/rerun-warnings", operatorMutationIngressGuard);
  app.use("/api/v1/ocr/files", operatorOpaqueIngressGuard);
  app.use("/api/v1/workbooks", operatorMutationIngressGuard);
  app.use("/api/v1/workbooks/types", operatorMutationIngressGuard);
  app.use("/api/v1/workbooks/import", operatorMutationIngressGuard);
  app.use("/api/v1/workbooks/:libraryId/clone", operatorMutationIngressGuard);
  app.use("/api/v1/workbooks/:libraryId/library-actions", operatorMutationIngressGuard);
  app.use("/api/v1/workbooks/:libraryId/save", operatorMutationIngressGuard);
  app.use("/api/v1/workbooks/:libraryId/copy-mapping", operatorMutationIngressGuard);

  app.post("/api/v1/debug/errors", debugReportHandler(deps, debugEvents, debugReportRunReader));
  registerDashboardFeatures(app, deps, debugEvents);
  if (deps.staticBundle !== undefined) app.use("*", staticBundleHandler(deps.staticBundle));

  app.notFound((c) => c.json(wireError("ROUTE_NOT_FOUND", `no route serves ${c.req.method} ${c.req.path}`, false), 404));

  return app;
}
