import { CatalogedError } from "../../models/failures/cataloged-error.js";
import type { ErrorCatalogCode } from "../../models/failures/error-catalog.js";
import type { ProfileBusyCounts } from "../../models/profiles/public-profile.js";

export class ProfileRuntimeStartFailedError extends CatalogedError<"PROFILE_RUNTIME_START_FAILED"> {
  constructor(options: ErrorOptions) {
    super("PROFILE_RUNTIME_START_FAILED", { disposition: "failed", retryable: false, wireText: "catalog" }, undefined, options);
    this.name = "ProfileRuntimeStartFailedError";
  }
}

export class ProfileSessionRefusedError extends CatalogedError {
  readonly unreadableWriteRunId: string | undefined;
  readonly busyCounts: ProfileBusyCounts | undefined;
  constructor(code: ErrorCatalogCode, options?: ErrorOptions & { unreadableWriteRunId?: string | undefined; readonly busyCounts?: ProfileBusyCounts | undefined }) {
    super(code, { disposition: "refused", retryable: false, wireText: "catalog" }, undefined, options);
    this.name = "ProfileSessionRefusedError";
    this.unreadableWriteRunId = options?.unreadableWriteRunId;
    this.busyCounts = options?.busyCounts;
  }
}
