import { z } from "zod";
import { type CommandId, RunIdSchema } from "../../rules/identity/ids.js";
import { ERROR_CATALOG } from "../failures/error-catalog.js";
import { PreflightReadinessWireSchema } from "../preflight/preflight-contract.js";
import { WireErrorSchema } from "../dashboard/primitives.js";
import { clientCauseRowAccepted } from "../failures/error-origins.js";
import { BulkRunCommandResponseSchema, CommandRejectionCodeSchema, CommandResultSchema, type RunWorkerStartupFailure } from "../../rules/commands/commands.js";
export const DashboardErrorReportSchema = z.strictObject({
  reportId: z.uuid(), clientId: z.string().min(1).max(128), release: z.string().min(1).max(128),
  route: z.string().min(1).max(512), surface: z.string().min(1).max(128), code: z.string().min(1).max(128),
  message: z.string().max(32768), stack: z.string().max(32768).optional(), status: z.number().int().min(100).max(599).optional(),
  runId: RunIdSchema.optional(),
  reason: z.string().min(1).max(128).regex(/^[a-z0-9-]+$/u).optional(),
});
export type DashboardErrorReport = z.infer<typeof DashboardErrorReportSchema>;

export const DASHBOARD_REQUEST_REPORT_MESSAGE = "Dashboard request did not complete successfully";
export const DASHBOARD_UNHANDLED_ERROR = "DASHBOARD_UNHANDLED_ERROR";

export function dashboardReportAccepted(report: DashboardErrorReport): boolean {
  if (report.code === DASHBOARD_UNHANDLED_ERROR) return true;
  return report.message === DASHBOARD_REQUEST_REPORT_MESSAGE ? report.stack === undefined : clientCauseRowAccepted(report);
}

const FailureOutcomeSchema = z.object({ state: z.enum(["error", "failed", "refused", "rejected", "conflict", "unknown", "uncertain", "unavailable"]), code: z.string().optional() });
const TRANSPORT_CODES = new Set(["SCHEMA_INVALID", "INTERNAL_FAILURE", "REQUEST_IDENTITY_REFUSED", "ROUTE_NOT_FOUND", "SECTION_UNAVAILABLE", "PROJECTION_DEGRADED", "DEBUG_REPORT_INVALID", "DEBUG_REPORT_RATE_LIMIT", "DEBUG_REPORT_SIZE_LIMIT"]);

const EXPECTED_READINESS_CODES = new Set(["PREFLIGHT_EVIDENCE_EXPIRED", "PREFLIGHT_EVIDENCE_MISSING", "PREFLIGHT_EVIDENCE_STALE", "PREFLIGHT_SAMPLE_READ_ONLY"]);

export function debugFailureOutcome(value: unknown, status = 200, readRoute?: string): { code: string; reason: string } | undefined {
  if (status === 200 && readRoute === "/api/v1/preflight") {
    const readiness = PreflightReadinessWireSchema.safeParse(value);
    if (!readiness.success) return { code: "DASHBOARD_READ_FAILED", reason: "response-contract-invalid" };
    const { data } = readiness;
    if (data.state === "present") return undefined;
    if (data.code === undefined) return { code: "DASHBOARD_READ_FAILED", reason: "readiness-code-missing" };
    if (data.code === "PREFLIGHT_EVIDENCE_EXPIRED" && data.lastCompleted === undefined) return { code: data.code, reason: "readiness-report-missing" };
    if (EXPECTED_READINESS_CODES.has(data.code)) return undefined;
  }
  return requestFailure(value, status);
}

function requestFailure(value: unknown, status: number) {
  if (z.object({ state: z.literal("signed-out"), remoteRevocation: z.literal("unconfirmed") }).safeParse(value).success) {
    return { code: "CHATGPT_AUTH_UNAVAILABLE", reason: "remote-revocation-unconfirmed" };
  }
  const parsed = FailureOutcomeSchema.safeParse(value);
  if (!parsed.success && status < 400) return undefined;
  const state = parsed.success ? parsed.data.state : "error";
  const own = parsed.success ? parsed.data.code : undefined;
  const known = own !== undefined && (Object.hasOwn(ERROR_CATALOG, own) || TRANSPORT_CODES.has(own) || CommandRejectionCodeSchema.safeParse(own).success);
  return failureReason(value, status, state, known ? own : undefined);
}

function failureReason(value: unknown, status: number, state: string, knownCode: string | undefined) {
  const code = knownCode !== undefined ? knownCode : state === "conflict" ? "COMMAND_CONFLICT" : state === "rejected" || state === "refused" ? "COMMAND_REFUSED" : "DASHBOARD_READ_FAILED";
  if (knownCode === undefined && code === "DASHBOARD_READ_FAILED" && status >= 400 && !WireErrorSchema.safeParse(value).success) return { code, reason: "response-contract-invalid" };
  const uncertain = state === "unknown" || state === "uncertain";
  return { code, reason: uncertain ? "outcome-unknown" : state === "refused" || state === "rejected" || state === "conflict" ? "operation-refused" : "operation-failed" };
}

function startupFailure(startup: RunWorkerStartupFailure, commandId: CommandId) {
  return { code: startup.code, reason: startup.state === "unknown" ? "outcome-unknown" : "operation-refused",
    correlationId: startup.commandId ?? commandId };
}

export function debugFailureOutcomes(value: unknown, status = 200, readRoute?: string): (NonNullable<ReturnType<typeof debugFailureOutcome>> & { correlationId?: string })[] {
  if (status === 200 && readRoute === "/api/v1/preflight") {
    const failure = debugFailureOutcome(value, status, readRoute);
    return failure === undefined ? [] : [failure];
  }
  const command = CommandResultSchema.safeParse(value);
  if (command.success && (command.data.state === "applied" || command.data.state === "already-applied") && command.data.workerStartup !== undefined) {
    return [startupFailure(command.data.workerStartup, command.data.commandId)];
  }
  const bulk = BulkRunCommandResponseSchema.safeParse(value);
  if (bulk.success && bulk.data.state === "vector") return bulk.data.results.flatMap(result => {
    if (result.outcome === "applied") {
      return result.workerStartup === undefined ? [] : [startupFailure(result.workerStartup, result.commandId)];
    }
    const failure = debugFailureOutcome({ state: result.outcome === "errored" ? "error" : result.outcome,
      code: "code" in result ? result.code : undefined });
    return failure === undefined ? [] : [{ ...failure, correlationId: result.commandId }];
  });
  const failure = debugFailureOutcome(value, status, readRoute);
  return failure === undefined ? [] : [failure];
}

const DIAGNOSTIC_ROUTE_ROOTS = new Set(["application-lifecycle", "bootstrap", "calendar", "dashboard", "search", "exports", "commands", "settings", "preflight", "profile", "runs", "queue", "start-plans", "rerun-warnings", "intake", "ocr", "workbooks", "assistant", "storage", "notifications", "explorer", "reports", "data", "trust"]);

export function diagnosticRequestRoute(path: string): string {
  const [route, query] = path.split(/[?#]/u, 2);
  if (route === "/events/v1") {
    const topics = new URLSearchParams(query).get("topics");
    if (/^dashboard-day:\d{4}-\d{2}-\d{2},run:[^,]+$/u.test(topics ?? "")) return "/events/v1/dashboard-day/run";
    if (/^dashboard-day:\d{4}-\d{2}-\d{2}$/u.test(topics ?? "")) return "/events/v1/dashboard-day";
    return route;
  }
  if (route === "/events/v1/dashboard-day" || route === "/events/v1/dashboard-day/run") return route;
  const root = route?.split("/")[3];
  return root !== undefined && DIAGNOSTIC_ROUTE_ROOTS.has(root) ? `/api/v1/${root}` : "/api/v1";
}
