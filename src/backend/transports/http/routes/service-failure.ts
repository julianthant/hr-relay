import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { DiagnosticBundleBytesMissingError, DiagnosticBundleCorruptError, ProjectionDegradedError, RequestIdentityRefusedError, SectionUnavailableError, TargetNotFoundError } from "../../../runs/commands/refusals.js";
import { ProtectedSubjectDisplayRefusedError } from "../../../runs/start/protected-input.js";
import { StartStepOmissionRefusedError } from "../../../runs/start/step-selection.js";
import { browserLoginFailure } from "../../../systems/browser-shared/login-contract.js";
import type { failureStatus, wireError as makeWireError } from "./failure-status.js";

type Failure = ReturnType<typeof failureStatus>;

export function serviceFailure(error: unknown, wireError: typeof makeWireError): Failure | undefined {
  const loginFailure = browserLoginFailure(error);
  if (loginFailure?.system === "sharepoint") return { status: 409, body: wireError(loginFailure.code, ERROR_CATALOG[loginFailure.code].text, false) };
  if (error instanceof ProtectedSubjectDisplayRefusedError) return { status: 409, body: wireError(error.code, error.message, false) };
  return undefined;
}

export function refusalFailure(error: unknown, wireError: typeof makeWireError): Failure | undefined {
  if (error instanceof TargetNotFoundError) return { status: 404, body: wireError("TARGET_NOT_FOUND", error.message, false) };
  if (error instanceof StartStepOmissionRefusedError) return { status: 400, body: wireError("START_STEP_OMISSION_REFUSED", error.message, false) };
  if (error instanceof SectionUnavailableError) return { status: 409, body: wireError("SECTION_UNAVAILABLE", error.message, false) };
  if (error instanceof RequestIdentityRefusedError) return { status: 403, body: wireError("REQUEST_IDENTITY_REFUSED", error.message, false) };
  if (error instanceof ProjectionDegradedError) return { status: 500, body: wireError("PROJECTION_DEGRADED", error.message, true) };
  if (error instanceof DiagnosticBundleBytesMissingError) return { status: 500, body: wireError("DIAGNOSTIC_BUNDLE_BYTES_MISSING", error.message, false) };
  if (error instanceof DiagnosticBundleCorruptError) return { status: 500, body: wireError("DIAGNOSTIC_BUNDLE_CORRUPT", error.message, false) };
  return undefined;
}
