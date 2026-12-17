import { CatalogedError } from "../../../models/failures/cataloged-error.js";

export type CanonicalCredentialKind = "protected" | "duo" | "chatgpt";
export type CanonicalCredentialRecord = Readonly<{ revision: number; value: unknown }>;
export type CredentialCode = "CREDENTIAL_BUSY" | "CREDENTIAL_CONFLICT" | "CREDENTIAL_UNCERTAIN" | "CREDENTIAL_UNAVAILABLE";

export class CanonicalCredentialError extends CatalogedError<CredentialCode> {
  constructor(code: CredentialCode, options?: ErrorOptions) {
    super(code, { disposition: "failed", retryable: false, wireText: "catalog" }, undefined, options);
    this.name = "CanonicalCredentialError";
  }
}

type HoldCode =
  | "CREDENTIAL_ABANDONED_SIGNUP_HELD"
  | "CREDENTIAL_CONVERSION_COUNTER_UNPROVED"
  | "CREDENTIAL_CONVERSION_REQUIRED"
  | "CREDENTIAL_CONVERSION_UNSUPPORTED"
  | "CREDENTIAL_CREATE_KEY_MISSING"
  | "CREDENTIAL_OPERATION_PENDING";

export class CredentialMaintenanceHold extends CatalogedError<HoldCode> {
  constructor(code: HoldCode, options?: ErrorOptions) {
    super(code, { disposition: "refused", retryable: false, wireText: "catalog" }, undefined, options);
    this.name = "CredentialMaintenanceHold";
  }
}
