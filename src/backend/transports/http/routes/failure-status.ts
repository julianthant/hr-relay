import { z } from "zod";
import { WireErrorSchema } from "../../../../models/dashboard/primitives.js";
import { catalogedError } from "../../../../models/failures/cataloged-error.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { preflightRunnerTimeout } from "../../../../models/preflight/preflight.js";
import { CanonicalCredentialError, CredentialMaintenanceHold } from "../../../storage/configuration/canonical-credential-store.js";
import { PreflightAdmissionRefusal, PreflightObservationChangedError } from "../../../../rules/preflight/preflight-admission.js";
import { RerunRefusedError } from "../../../runs/start/rerun.js";
import { CATALOG_HTTP_STATUS, httpFailure } from "./failure-http.js";
import { refusalFailure, serviceFailure } from "./service-failure.js";

export type WireError = z.infer<typeof WireErrorSchema>;

export function wireError(code: string, message: string, retryable: boolean): WireError {
  return WireErrorSchema.parse({ state: "error", code, message, retryable });
}

export class MalformedCommandJsonError extends Error {
  constructor(cause: SyntaxError) {
    super("command-json-invalid", { cause });
    this.name = "MalformedCommandJsonError";
  }
}

export function failureStatus(
  error: unknown,
): { status: 400 | 403 | 404 | 409 | 500 | 503; body: Record<string, unknown> } {
  const cataloged = catalogedError(error);
  if (cataloged !== undefined) return httpFailure(cataloged, wireError);
  if (error instanceof Error && error.name === "DashboardReadModelError" && "code" in error && error.code === "DASHBOARD_READ_MODEL_UNAVAILABLE") {
    return { status: 503, body: wireError(error.code, ERROR_CATALOG[error.code].text, true) };
  }
  if (error instanceof CredentialMaintenanceHold) {
    return { status: CATALOG_HTTP_STATUS.refused, body: wireError(error.code, ERROR_CATALOG[error.code].text, false) };
  }
  if (error instanceof CanonicalCredentialError) {
    return { status: CATALOG_HTTP_STATUS.failed, body: wireError(error.code, ERROR_CATALOG[error.code].text, false) };
  }
  if (error instanceof z.ZodError) {
    return { status: 400, body: wireError("SCHEMA_INVALID", z.prettifyError(error), false) };
  }
  if (error instanceof MalformedCommandJsonError) {
    return { status: 500, body: wireError("INTERNAL_FAILURE", "The command request body must be valid JSON.", false) };
  }
  return serviceFailure(error, wireError) ?? preflightFailure(error) ?? refusalFailure(error, wireError)
    ?? { status: 500, body: wireError("INTERNAL_FAILURE", ERROR_CATALOG.INTERNAL_FAILURE.text, false) };
}

function preflightFailure(error: unknown): ReturnType<typeof failureStatus> | undefined {
  const timeout = preflightRunnerTimeout(error);
  if (timeout !== undefined) {
    return { status: 409, body: wireError("PREFLIGHT_TIMEOUT", `${ERROR_CATALOG.PREFLIGHT_TIMEOUT.text} (${timeout.check})`, false) };
  }
  if (error instanceof PreflightAdmissionRefusal) return { status: 409, body: wireError(`PREFLIGHT_${error.reason.toUpperCase().replaceAll("-", "_")}`, error.message, false) };
  if (error instanceof RerunRefusedError) {
    return { status: error.code === "target-not-found" ? 404 : 409,
      body: { ...wireError("RERUN_REFUSED", error.message, false), refusalCode: error.code } };
  }
  if (error instanceof AggregateError) {
    const changed = error.errors.find((failure) => failure instanceof PreflightObservationChangedError);
    if (changed instanceof PreflightObservationChangedError) {
      return { status: 409, body: wireError(`PREFLIGHT_${changed.reason.toUpperCase().replaceAll("-", "_")}`, changed.message, false) };
    }
  }
  return undefined;
}
