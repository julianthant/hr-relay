import { AssistantAuthorizationError } from "../../../assistant/authorization.js";
import { serviceFailure } from "./service-failure.js";
import { ERROR_CATALOG,createErrorCatalogFailure,formatErrorCatalogFailure } from "../../../../models/failures/error-catalog.js";
import { CredentialMaintenanceHold } from "../../../storage/configuration/canonical-credential-store.js";
import { PreflightAdmissionRefusal, PreflightObservationChangedError } from "../../../../rules/preflight/preflight-admission.js";
import { preflightRunnerTimeout } from "../../../../models/preflight/preflight.js";
import { OcrReviewRefusedError } from "../../../processing/ocr/review-authority.js";
import { OcrSourceRefusedError } from "../../../runs/commands/ocr-source-service.js";
import { StartupCrashRecoveryRefusedError } from "../../../runs/lifecycle/startup-crash-recovery.js";
import { ProtectedSubjectDisplayRefusedError } from "../../../runs/start/protected-input.js";
import { RerunRefusedError } from "../../../runs/start/rerun.js";

import { z } from "zod";
import { WireErrorSchema } from "../../../../models/dashboard/primitives.js";
import { DiagnosticBundleBytesMissingError,DiagnosticBundleCorruptError,LogDisplayRefusedError,LogIdentityRefusedError,ProjectionDegradedError,RequestIdentityRefusedError,SampleRunRefusedError,SectionUnavailableError,TargetNotFoundError } from "../../../runs/commands/refusals.js";
import { CommandIdReusedError } from "../../../../rules/commands/commands.js";
import { StartStepOmissionRefusedError } from "../../../runs/start/step-selection.js";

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
  if (error instanceof Error && error.name === "DashboardReadModelError" && "code" in error && error.code === "DASHBOARD_READ_MODEL_UNAVAILABLE") {
    return { status: 503, body: wireError(error.code, ERROR_CATALOG[error.code].text, true) };
  }
  if (error instanceof CredentialMaintenanceHold) return { status: 409, body: wireError(error.code, ERROR_CATALOG[error.code].text, false) };
  if (error instanceof OcrSourceRefusedError || error instanceof OcrReviewRefusedError) return { status: 409,
    body: wireError(error.code, ERROR_CATALOG[error.code].text, false) };
  if (error instanceof StartupCrashRecoveryRefusedError) return { status: 409, body: wireError(error.code, ERROR_CATALOG[error.code].text, false) };
  if (error instanceof AssistantAuthorizationError) return { status: 409, body: wireError(error.code, ERROR_CATALOG[error.code].text, false) };
  if (error instanceof z.ZodError) {
    return { status: 400, body: wireError("SCHEMA_INVALID", z.prettifyError(error), false) };
  }
  if (error instanceof MalformedCommandJsonError) {
    return { status: 500, body: wireError("INTERNAL_FAILURE", "The command request body must be valid JSON.", false) };
  }
  return serviceFailure(error, wireError) ?? commandFailure(error);
}

function commandFailure(error: unknown): ReturnType<typeof failureStatus> {
  if (error instanceof ProtectedSubjectDisplayRefusedError) return { status: 409, body: wireError(error.code, error.message, false) };
  const timeout = preflightRunnerTimeout(error);
  if (timeout !== undefined) {
    return { status: 409, body: wireError("PREFLIGHT_TIMEOUT", `${ERROR_CATALOG.PREFLIGHT_TIMEOUT.text} (${timeout.check})`, false) };
  }
  if (error instanceof PreflightAdmissionRefusal) return { status: 409, body: wireError(`PREFLIGHT_${error.reason.toUpperCase().replaceAll("-", "_")}`, error.message, false) };
  if (error instanceof CommandIdReusedError) return { status: 400, body: wireError(error.code, ERROR_CATALOG[error.code].text, false) };
  if (error instanceof TargetNotFoundError) {
    return { status: 404, body: wireError("TARGET_NOT_FOUND", error.message, false) };
  }
  if (error instanceof SampleRunRefusedError) return { status: 409, body: wireError(error.code, error.message, false) };
  if (error instanceof RerunRefusedError) {
    return { status: error.code === "target-not-found" ? 404 : 409,
      body: { ...wireError("RERUN_REFUSED", error.message, false), refusalCode: error.code } };
  }
  if (error instanceof StartStepOmissionRefusedError) {

    return { status: 400, body: wireError("START_STEP_OMISSION_REFUSED", error.message, false) };
  }
  return evidenceFailure(error);
}

function evidenceFailure(error: unknown): ReturnType<typeof failureStatus> {
  if (error instanceof LogIdentityRefusedError || error instanceof LogDisplayRefusedError) {
    return { status: 409, body: wireError(error.code,
      formatErrorCatalogFailure(createErrorCatalogFailure(error.code, {})).text, false) };
  }
  if (error instanceof SectionUnavailableError) {
    return { status: 409, body: wireError("SECTION_UNAVAILABLE", error.message, false) };
  }
  if (error instanceof RequestIdentityRefusedError) {
    return { status: 403, body: wireError("REQUEST_IDENTITY_REFUSED", error.message, false) };
  }
  if (error instanceof ProjectionDegradedError) {
    return { status: 500, body: wireError("PROJECTION_DEGRADED", error.message, true) };
  }
  if (error instanceof DiagnosticBundleBytesMissingError) {
    return { status: 500, body: wireError("DIAGNOSTIC_BUNDLE_BYTES_MISSING", error.message, false) };
  }
  if (error instanceof DiagnosticBundleCorruptError) {
    return { status: 500, body: wireError("DIAGNOSTIC_BUNDLE_CORRUPT", error.message, false) };
  }
  if (error instanceof AggregateError) {
    const changed = error.errors.find((failure) => failure instanceof PreflightObservationChangedError);
    if (changed instanceof PreflightObservationChangedError) {
      return { status: 409, body: wireError(`PREFLIGHT_${changed.reason.toUpperCase().replaceAll("-", "_")}`, changed.message, false) };
    }
  }
  return { status: 500, body: wireError("INTERNAL_FAILURE", ERROR_CATALOG.INTERNAL_FAILURE.text, false) };
}
