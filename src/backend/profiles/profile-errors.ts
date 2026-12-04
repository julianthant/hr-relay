import { operatorFailureSentence, type ErrorCatalogCode } from "../../models/failures/error-catalog.js";
import type { ProfileBusyCounts } from "../../models/profiles/public-profile.js";

export class ProfileRuntimeStartFailedError extends Error {
  readonly code = "PROFILE_RUNTIME_START_FAILED";
  constructor(options: ErrorOptions) { super(operatorFailureSentence("PROFILE_RUNTIME_START_FAILED"), options); this.name = "ProfileRuntimeStartFailedError"; }
}

export class ProfileSessionRefusedError extends Error {
  readonly busyCounts: ProfileBusyCounts | undefined;
  constructor(readonly code: ErrorCatalogCode, options?: ErrorOptions & { readonly busyCounts?: ProfileBusyCounts | undefined }) {
    super(operatorFailureSentence(code), options);
    this.name = "ProfileSessionRefusedError";
    this.busyCounts = options?.busyCounts;
  }
}
