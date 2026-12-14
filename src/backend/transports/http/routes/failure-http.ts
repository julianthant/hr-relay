import type { CatalogedError } from "../../../../models/failures/cataloged-error.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import type { ProtectedSubjectDisplayRefusedError } from "../../../runs/start/protected-input.js";
import type { wireError } from "./failure-status.js";

export const CATALOG_HTTP_STATUS = Object.freeze({
  refused: 409,
  invalid: 400,
  "not-found": 404,
  unavailable: 503,
  failed: 500,
} satisfies Record<CatalogedError["disposition"], 400 | 404 | 409 | 500 | 503>);

export function httpFailure(error: CatalogedError | ProtectedSubjectDisplayRefusedError, makeWireError: typeof wireError) {
  const message = error.wireText === "message" ? error.message : ERROR_CATALOG[error.code].text;
  return { status: CATALOG_HTTP_STATUS[error.disposition], body: makeWireError(error.code, message, error.retryable) };
}
