import type { CredentialStore } from "../../../models/config/credential-store.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";

const storeOwners = new WeakMap<CredentialStore, RuntimeAdmission>();

export function registerCredentialStoreOwner(store: CredentialStore, admission: RuntimeAdmission): void {
  storeOwners.set(store, admission);
}

export function assertCredentialStoreOwner(store: CredentialStore, admissionInput: RuntimeAdmission): void {
  const admission = requireRuntimeAdmission(admissionInput);
  if (storeOwners.get(store) !== admission) throw new Error("credential-store-owner-mismatch");
}
