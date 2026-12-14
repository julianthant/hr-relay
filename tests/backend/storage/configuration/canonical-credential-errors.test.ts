import assert from "node:assert/strict";
import { it } from "vitest";
import { CanonicalCredentialError, CredentialMaintenanceHold } from "../../../../src/backend/storage/configuration/canonical-credential-errors.js";
import { failureStatus } from "../../../../src/backend/transports/http/routes/failure-status.js";
import { CatalogedError } from "../../../../src/models/failures/cataloged-error.js";
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";

it.each([
  { code: "CREDENTIAL_BUSY", status: 500 },
  { code: "CREDENTIAL_CONFLICT", status: 500 },
  { code: "CREDENTIAL_UNCERTAIN", status: 500 },
  { code: "CREDENTIAL_UNAVAILABLE", status: 500 },
  { code: "CREDENTIAL_ABANDONED_SIGNUP_HELD", status: 409 },
  { code: "CREDENTIAL_CONVERSION_COUNTER_UNPROVED", status: 409 },
  { code: "CREDENTIAL_CONVERSION_REQUIRED", status: 409 },
  { code: "CREDENTIAL_CONVERSION_UNSUPPORTED", status: 409 },
  { code: "CREDENTIAL_CREATE_KEY_MISSING", status: 409 },
  { code: "CREDENTIAL_OPERATION_PENDING", status: 409 },
] as const)("uses the catalog response for $code", (row) => {
  const { code, status } = row;
  const cause = new Error("private cause");
  const error = status === 409
    ? new CredentialMaintenanceHold(code, { cause })
    : new CanonicalCredentialError(code, { cause });
  assert.ok(error instanceof CatalogedError);
  assert.equal(error.cause, cause);
  const message = ERROR_CATALOG[code].text;
  assert.equal(error.message, message);
  error.message = "private detail";
  assert.deepEqual(failureStatus(error), {
    status,
    body: { state: "error", code, message, retryable: false },
  });
});
