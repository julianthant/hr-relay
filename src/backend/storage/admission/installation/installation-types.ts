import type { AssistantDisconnect } from "../../../../models/profiles/account-deletion-notice.js";
import type { z } from "zod";
import type { LogoutOperationSchema, SignUpOperationSchema, ProfileOperation, ProfileRegistryDocument, ProfileSelectionChangeReason } from "../../../../models/profiles/profile.js";
import type { FlatStartCleanIntent } from "../../maintenance/flat-start-clean.js";
import type { StoppedBackupClosure } from "../../maintenance/profile-inventory.js";
import type { AuthorityDatabase } from "../../sqlite/authority-database.js";
import type { StartupLogoutConversion } from "../../sqlite/authority-upgrades.js";
import type { RuntimeAdmission, StartupRegistrationProof } from "../admission.js";
import type { RuntimeLocator, StoppedProfileControlUpgradeAdmission } from "../installation.js";
import type { ProfilePublicationRead } from "./machine-registry.js";
import type { CanonicalCredentialPublicationSourceSchema, CanonicalCredentialRestoreSnapshotSchema } from "../../configuration/canonical-credential-store.js";
import type { PrivateFileLock } from "../../configuration/credential-safe-file.js";
import type { OfflineMaintenanceOperation, RuntimeLifetimeLock, WorkerRuntimeLifetimeLock } from "../lifetime-lock.js";
import type { AuthorityRestoreInput, AuthorityRestoreVerifier, ProfileRestoreContext } from "./authority-restore-evidence.js";
import type { AccountDeletionAttempt } from "./account-deletion-intent.js";

export type InstallationMode = "shared" | "exclusive";

export type InstallationLeaseIdentity = Readonly<{ assertHeld(): void }>;

export type FixedLayoutLease = InstallationLeaseIdentity & Readonly<{
  lifetime: RuntimeLifetimeLock | WorkerRuntimeLifetimeLock;
  assertOfflineMaintenance(operation: OfflineMaintenanceOperation): void;
  readInstallationContext(): Readonly<{ workspace: string }>;
}>;

export type InstallationMutation = <T>(callback: (held: PrivateFileLock) => T) => T;

export type AuthorityRestoreMethods = Readonly<{
  captureProfileRestore(profileId: string, credentials: z.infer<typeof CanonicalCredentialRestoreSnapshotSchema>, loss?: ProfileRestoreContext["loss"]): ProfileRestoreContext;
  assertProfileRestoreHeld(input: AuthorityRestoreInput, restore: OfflineMaintenanceOperation): void;
  readAuthorityRestore(operationId: string): AuthorityRestoreInput;
  beginAuthorityRestore(input: AuthorityRestoreInput, restore: OfflineMaintenanceOperation): void;
  settleAuthorityRestore(input: AuthorityRestoreInput, verify: AuthorityRestoreVerifier, restore: OfflineMaintenanceOperation): void;
}>;

export type InstallationLease = Readonly<{ retainSourceClosure(error: unknown): void; lifetime: RuntimeLifetimeLock | WorkerRuntimeLifetimeLock; mode: InstallationMode; locator: RuntimeLocator;
  assertHeld(): void; assertFixedProcessLockRoot(workspaceRoot: string, processLockRoot: string): void;
  beginOfflineMaintenance(): OfflineMaintenanceOperation;
  offlineMaintenanceOperation(): OfflineMaintenanceOperation;
  assertOfflineMaintenance(operation: OfflineMaintenanceOperation): void;
  readProfileRegistry(): ProfileRegistryDocument;
  readProfileOperations(): readonly ProfileOperation[];
  withDashboardRegistryProof<T>(check: () => T): Promise<T>;
  observeDashboardReadCustody(path: string): (() => boolean) | undefined;
  requiresFlatStoreMigration(): boolean;
  flatStoreMigrationPending(): boolean;
  readFlatStartCleanIntent(): FlatStartCleanIntent | undefined;
  prepareFlatStartClean(restore: OfflineMaintenanceOperation, backup: RuntimeAdmission, closure: StoppedBackupClosure): Promise<void>;
  startCleanFlatStore(restore: OfflineMaintenanceOperation, backup: RuntimeAdmission, closure: StoppedBackupClosure): Promise<void>;
  assertProfileAccountDeletionArchiveClear(profileId: string, confirmedEpoch: number): void;
  prepareProfileAccountDeletion(profileId: string, confirmedEpoch: number, assistant: AssistantDisconnect): AccountDeletionAttempt;
  deleteProfileAccount(profileId: string, epoch: number, attempt?: AccountDeletionAttempt): void;
  abortUnpublishedProfile(operation: z.infer<typeof SignUpOperationSchema>, head?: z.infer<typeof CanonicalCredentialPublicationSourceSchema.shape.head>): boolean;
  reclassifyIncompleteProfile(profile: RuntimeAdmission): void;
  resumeIncompleteProfileDraft(profileId: string, restore: OfflineMaintenanceOperation): boolean;
  assertColdPendingLogout(operation: z.infer<typeof LogoutOperationSchema>): void;
  capturePendingProfileLogout(operation: z.infer<typeof LogoutOperationSchema>): Readonly<{ assertHeld(publication?: ProfilePublicationRead): void }>;
  readStartupProfileIds(): readonly string[];
  captureStoppedProfileUpgrade(profileId: string, purpose: "manual" | "startup" | "layout"): Readonly<{
    assertHeld(): void; logout?: z.infer<typeof LogoutOperationSchema>;
    settleLogout(conversion: StartupLogoutConversion): void;
  }>;
  publishProfileRegistration(operation: z.infer<typeof SignUpOperationSchema>, profile: RuntimeAdmission, proof?: StartupRegistrationProof): void;
  publishProfileRegistry(expected: ProfileRegistryDocument, document: ProfileRegistryDocument, reason?: ProfileSelectionChangeReason): void;
  beginProfileSignUp(fields: Omit<z.infer<typeof SignUpOperationSchema>, "operationId" | "profileId" | "commandId" | "writeId" | "schemaVersion" | "kind" | "phase" | "onboarding" | "credentials">): z.infer<typeof SignUpOperationSchema>;
  publishProfileOperation(operation: ProfileOperation | string): void;
  completeStoppedLogout(admission: RuntimeAdmission, operation: z.infer<typeof LogoutOperationSchema>, restore: OfflineMaintenanceOperation, source: AuthorityDatabase): void;
  publishStoppedLogoutSettlement(options: Readonly<{
    admission: RuntimeAdmission;
    expected: z.infer<typeof LogoutOperationSchema>;
    input: z.infer<typeof LogoutOperationSchema>;
    restore: OfflineMaintenanceOperation;
    source: AuthorityDatabase;
  }>): void;
  readInstallationContext(): Readonly<{ workspace: string; locator: RuntimeLocator }>;
  release(): void }>;
export type ExclusiveInstallationLease = InstallationLease & AuthorityRestoreMethods;

export type StoppedControlInspection = Pick<InstallationLease, "assertHeld" | "release" | "retainSourceClosure" | "readInstallationContext" | "assertFixedProcessLockRoot"> & Readonly<{
  locator: RuntimeLocator;
  operation: OfflineMaintenanceOperation;
  beginUpgrade(held: OfflineMaintenanceOperation): StoppedProfileControlUpgradeAdmission;
}>;
