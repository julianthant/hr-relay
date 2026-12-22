import type { ProfileRegistryDocument, SignUpOperation } from "../../../models/profiles/profile.js";
import type { InstallationLease } from "./installation.js";
import type { OfflineMaintenanceOperation } from "./lifetime-lock.js";

export type ValidateWorkspaceRow = (document: ProfileRegistryDocument, row: ProfileRegistryDocument["profiles"][number],
  operation: SignUpOperation) => void;

type RegistrationCustody = Readonly<{
  inspect(operation: SignUpOperation, validate: ValidateWorkspaceRow): boolean;
  complete(operation: SignUpOperation, restore: OfflineMaintenanceOperation, proveCredentials: () => void, validate: ValidateWorkspaceRow): void;
}>;

const issued = new WeakMap<InstallationLease, RegistrationCustody>();

export function bindWorkspaceRegistration(lease: InstallationLease, custody: RegistrationCustody): void {
  issued.set(lease, custody);
}

export function workspaceRegistrationCustody(lease: InstallationLease): RegistrationCustody {
  const custody = issued.get(lease);
  if (custody === undefined) throw new Error("unissued installation lease");
  return custody;
}
