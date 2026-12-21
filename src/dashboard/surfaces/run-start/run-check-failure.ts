import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { DashboardClientError } from "../../client/errors.js";
import { readDeadlineExpired } from "../../client/read-deadline.js";

function httpStatusFailure(cause: DashboardClientError): string | undefined {
  if (cause.kind !== "http" || cause.status === undefined || cause.status < 400) return undefined;
  if ((cause.status === 409 || cause.status === 429) && cause.code?.startsWith("PREFLIGHT_")) return cause.message;
  return `The readiness service returned HTTP ${String(cause.status)}.`;
}

function clientFailure(cause: DashboardClientError): string | undefined {
  if (cause.code === "COMMAND_RESULT_IDENTITY_MISMATCH") return ERROR_CATALOG.COMMAND_RESULT_IDENTITY_MISMATCH.text;
  if ((cause.kind === "schema" && cause.code === undefined) || (cause.kind === "http" && cause.status !== undefined && cause.status >= 200 && cause.status < 300)) return "Relay received an invalid readiness response.";
  if (cause.kind === "network") return "Relay lost the connection while checking readiness.";
  return httpStatusFailure(cause);
}

export function runCheckFailure(error: unknown, fallback: string): string {
  if (error instanceof DashboardClientError && (error.code === "SETTINGS_READ_UNAVAILABLE"
    || (error.code === "PREFLIGHT_SETTINGS_UNAVAILABLE" && readDeadlineExpired(error)))) {
    return "Relay couldn’t check UCSD or Duo settings.";
  }
  const cause = error instanceof DashboardClientError && error.cause instanceof DashboardClientError ? error.cause : error;
  if (readDeadlineExpired(cause)) return "The readiness check request timed out.";
  const message = cause instanceof DashboardClientError ? clientFailure(cause) : undefined;
  if (message !== undefined) return message;
  return fallback;
}
