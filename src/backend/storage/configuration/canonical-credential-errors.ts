import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";

export type CanonicalCredentialKind = "protected" | "duo" | "chatgpt";
export type CanonicalCredentialRecord = Readonly<{ revision: number; value: unknown }>;
export type CredentialCode = "CREDENTIAL_BUSY" | "CREDENTIAL_CONFLICT" | "CREDENTIAL_UNCERTAIN" | "CREDENTIAL_UNAVAILABLE";
export class CanonicalCredentialError extends Error {
  constructor(readonly code: CredentialCode, options?: ErrorOptions) {
    super(ERROR_CATALOG[code].text, options); this.name = "CanonicalCredentialError";
  }
}
type HoldCode = "CREDENTIAL_ABANDONED_SIGNUP_HELD" | "CREDENTIAL_CONVERSION_COUNTER_UNPROVED" | "CREDENTIAL_CONVERSION_REQUIRED" | "CREDENTIAL_CONVERSION_UNSUPPORTED" | "CREDENTIAL_CREATE_KEY_MISSING" | "CREDENTIAL_OPERATION_PENDING";
export class CredentialMaintenanceHold extends Error {
  constructor(readonly code: HoldCode, options?: ErrorOptions) {
    super(ERROR_CATALOG[code].text, options); this.name = "CredentialMaintenanceHold";
  }
}
