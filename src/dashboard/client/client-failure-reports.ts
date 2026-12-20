import { ZodError } from "zod";
import { DASHBOARD_REQUEST_REPORT_MESSAGE, DashboardErrorReportSchema, debugFailureOutcome, type DashboardErrorReport } from "../../models/events/debug-report.js";
import { DashboardClientError, DashboardReportDeliveryError, dashboardErrorReported, dashboardRequestCancelled } from "./errors.js";
import type { ProfileSession } from "./profile-session.js";
import type { DashboardTransport, DashboardTransportFailure } from "./transport.js";

type ReportFailure = (failure: DashboardTransportFailure) => void;
type SendReport = (report: DashboardErrorReport) => Promise<void>;

export function createReportSender(transport: DashboardTransport, session: ProfileSession, currentRun: (() => DashboardErrorReport["runId"]) | undefined): SendReport {
  return async report => {
    if (session.current() === undefined) return;
    const runId = report.runId ?? currentRun?.();
    await transport.requestJson("/api/v1/debug/errors", { method: "POST", body: JSON.stringify(DashboardErrorReportSchema.parse({ ...report, ...(runId === undefined ? {} : { runId }) })) });
  };
}

export function createFailureReporter(session: ProfileSession, surface: () => string, send: SendReport): ReportFailure {
  const clientId = crypto.randomUUID();
  return failure => {
    if (session.current() === undefined) return;
    void send({ reportId: crypto.randomUUID(), clientId, release: "dashboard",
      route: failure.route, surface: surface(), code: failure.code, reason: failure.reason, ...(failure.status === undefined ? {} : { status: failure.status }),
      message: DASHBOARD_REQUEST_REPORT_MESSAGE })
      .catch(() => { window.reportError(new DashboardReportDeliveryError()); });
  };
}

function failureReason(error: unknown): string | undefined {
  if (error instanceof ZodError) return "response-schema-invalid";
  if (!(error instanceof DashboardClientError)) return "client-exception";
  if (error.kind === "schema") return "response-schema-invalid";
  return error.kind === "protocol" ? "response-protocol-invalid" : undefined;
}

function reportClientFailure(report: ReportFailure, error: unknown, method: string): never {
  if (dashboardErrorReported(error) || dashboardRequestCancelled(error)) throw error;
  const reason = failureReason(error);
  if (reason !== undefined) {
    const failure = debugFailureOutcome({ state: "error", code: error instanceof DashboardClientError ? error.code : undefined });
    if (failure !== undefined) report({ ...failure, reason, route: `client:${method}` });
  }
  throw error;
}

export function reportMethodFailures<Client extends object>(client: Client, report: ReportFailure): void {
  for (const key of Object.keys(client)) {
    const method: unknown = Reflect.get(client, key);
    if (key === "reportError" || typeof method !== "function") continue;
    Object.defineProperty(client, key, { value: (...args: unknown[]): unknown => {
      try {
        const result: unknown = Reflect.apply(method, client, args);
        return result instanceof Promise ? result.catch((error: unknown) => reportClientFailure(report, error, key)) : result;
      } catch (error) { return reportClientFailure(report, error, key); }
    } });
  }
}
