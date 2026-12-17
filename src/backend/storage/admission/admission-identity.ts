import { CatalogedError } from "../../../models/failures/cataloged-error.js";
import type { RuntimeAdmission } from "./admission.js";

const issued = new WeakSet<RuntimeAdmission>();

export function registerRuntimeAdmission(admission: RuntimeAdmission): void {
  issued.add(admission);
}

export function requireRuntimeAdmission(value: RuntimeAdmission | undefined, publication?: Parameters<RuntimeAdmission["assertLive"]>[0]): RuntimeAdmission {
  if (value === undefined || !issued.has(value)) throw new Error("runtime-admission: required");
  value.assertLive(publication);
  return value;
}

export class ProfileBrowserRootRefusalError extends CatalogedError<"PROFILE_BROWSER_ROOT_REFUSED"> {
  constructor() {
    super("PROFILE_BROWSER_ROOT_REFUSED", { disposition: "refused", retryable: false, wireText: "catalog" });
    this.name = "ProfileBrowserRootRefusalError";
  }
}
