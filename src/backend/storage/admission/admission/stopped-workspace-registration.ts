import type { SignUpOperation } from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { InstallationLease } from "../installation.js";
import type { OfflineMaintenanceOperation } from "../lifetime-lock.js";
import { workspaceRegistrationCustody, type ValidateWorkspaceRow } from "../workspace-registration-custody.js";

const validateWorkspaceRow: ValidateWorkspaceRow = (document, row, operation) => {
  const { operationId, profileId, commandId, writeId, createdAt } = operation;
  const expected = { profileId, registration: { workspace: true, operationId, commandId, writeId, credentialRevision: 1 },
    createdAt, credentialState: "saved", duoState: "not-set-up", lifecycle: "ready" };
  if (!operation.workspace || operation.phase !== "publishing" || operation.credentials.phase !== "ready"
    || operation.credentials.operationId !== operationId || operation.credentials.protectedRevision !== 1
    || document.activeProfileId !== null || document.profiles.length !== 1 || document.retiredFirstDuo !== undefined
    || canonicalJsonStringify(row) !== canonicalJsonStringify(expected)) throw new Error("profile-startup-workspace-publication-mismatch");
};

export function hasPublishedWorkspace(lease: InstallationLease, operation: SignUpOperation): boolean {
  return workspaceRegistrationCustody(lease).inspect(operation, validateWorkspaceRow);
}

export function completePublishedWorkspaceRegistration(lease: InstallationLease, restore: OfflineMaintenanceOperation,
  operation: SignUpOperation, proveCredentials: () => void): void {
  workspaceRegistrationCustody(lease).complete(operation, restore, proveCredentials, validateWorkspaceRow);
}
