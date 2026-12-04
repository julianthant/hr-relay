import type { z } from "zod";
import type { CanonicalCredentialRestoreSnapshotSchema } from "../../configuration/canonical-credential-store.js";
import type { PrivateFileLock } from "../../configuration/credential-safe-file.js";
import type { OfflineMaintenanceOperation, RuntimeLifetimeLock, WorkerRuntimeLifetimeLock } from "../lifetime-lock.js";
import type { AuthorityRestoreInput, AuthorityRestoreVerifier, ProfileRestoreContext } from "./authority-restore-evidence.js";

export type InstallationMode = "shared" | "exclusive";

export type InstallationLeaseIdentity = Readonly<{ assertHeld(): void }>;

export type FixedLayoutLease = InstallationLeaseIdentity & Readonly<{
  lifetime: RuntimeLifetimeLock | WorkerRuntimeLifetimeLock;
  assertOfflineMaintenance(operation: OfflineMaintenanceOperation): void;
  readInstallationContext(): Readonly<{ workspace: string }>;
}>;

export type InstallationMutation = <T>(callback: (held: PrivateFileLock) => T) => T;

export type AuthorityRestoreMethods = Readonly<{
  captureProfileRestore(profileId: string, credentials: z.infer<typeof CanonicalCredentialRestoreSnapshotSchema>): ProfileRestoreContext;
  assertProfileRestoreHeld(input: AuthorityRestoreInput, restore: OfflineMaintenanceOperation): void;
  readAuthorityRestore(operationId: string): AuthorityRestoreInput;
  beginAuthorityRestore(input: AuthorityRestoreInput, restore: OfflineMaintenanceOperation): void;
  settleAuthorityRestore(input: AuthorityRestoreInput, verify: AuthorityRestoreVerifier, restore: OfflineMaintenanceOperation): void;
}>;
