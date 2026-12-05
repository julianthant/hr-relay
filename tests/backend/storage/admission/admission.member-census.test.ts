import assert from "node:assert/strict";
import { it } from "vitest";
import * as admissionModule from "../../../../src/backend/storage/admission/admission.js";

const { RuntimeAdmission } = admissionModule;

// The current class surface. Each #2039 facet PR moves names from these lists into its facet's list; only EXPORTS stays fixed.
const ACCESSORS = [
  "artifactRoot", "lifetime", "locator", "profileBinding", "stateRoot",
];
const METHODS = [
  "abortUnpublishedProfile", "acquireOfflineMaintenance", "admitProfile",
  "admitProfileAbort", "admitProfilePublication", "admitProfileSettlement",
  "admitStoppedProfile", "admitStoppedProfileBackup", "admitStoppedProfileRepair",
  "admitStoppedProfileSettingsUpgrade", "assertArtifactRoot", "assertAuthorityBackupSource",
  "assertAuthorityBackupWrite", "assertAuthorityDatabase", "assertAuthorityOpenMode",
  "assertAuthorityRestoreCurrent", "assertAutomaticRestoreBrowserRegistry", "assertBrowserRegistryCleanup",
  "assertBrowserRegistryCustody", "assertBrowserRegistryLaunch", "assertBrowserRegistryMaintenance",
  "assertCanonicalCredentialCreation", "assertCanonicalCredentialErasure", "assertCheckpointOnlyDatabase",
  "assertColdPendingLogout", "assertCredentialRead", "assertEvidenceSchemaConversion",
  "assertExclusive", "assertFixedLayoutDatabase", "assertFixedProcessLockRoot",
  "assertLive", "assertOfflineMaintenance", "assertPendingLogoutCompletionOwner",
  "assertPendingLogoutInspectionDatabase", "assertPendingLogoutNativeClose", "assertPendingLogoutPublicationOwner",
  "assertPendingLogoutSettlementDatabase", "assertProfileInitialization", "assertProfileMigration",
  "assertProfileRestoreOwner", "assertProfileRuntime", "assertReadOnlyAuthorityDatabase",
  "assertReadable", "assertReadyStoppedProfileLayoutOwner", "assertReadyStoppedProfileUpgradeOwner",
  "assertReleasedProfileInitialization", "assertStartupUpgradeLease", "assertStateRoot",
  "assertStoppedAuthorityBackup", "assertStoppedIncompleteProfileInventory", "assertStoppedProfile",
  "assertStoppedProfileUpgrade", "assertStoppedProtectedSettingsUpgrade", "assertStoppedProtectedSettingsWrite",
  "assertStoppedRestoreProjection", "assertStoppedStartupRecoveryDatabase", "assertStoppedStartupRegistrationInspection",
  "assertStorageRootsSafe", "assertWritable", "authorityBackupExpectedSource",
  "beginAuthorityRestore", "beginOfflineMaintenance", "beginProfileSignUp",
  "beginStoppedMachineControlUpgrade", "captureBrowserRegistryContext", "capturePendingLogoutSnapshot",
  "captureProfileRestore", "captureStartupRegistrationProofs", "commitPendingLogoutSettlement",
  "completePendingLogout", "completeStartupUpgradeLogout", "deleteProfileAccount",
  "fixedLayoutActivation", "fixedLayoutBindings", "flatBackupTiming",
  "forStartupProfileUpgrade", "forStoppedFlatBackup", "forStoppedIncompleteProfileInventory",
  "forStoppedLogoutSettlement", "forStoppedMaintenance", "forStoppedProfileLayout",
  "forStoppedProfileUpgrade", "hasCapturedAuthorityRestore", "hasCurrentBrowserRegistry",
  "isFlatBackup", "isInstallation", "isProfileInitialization",
  "maintenanceOperation", "observeDashboardReadCustody", "prepareFixedLayoutPublication",
  "preservesUnfinishedProfileState", "profileMaintenanceSchemaVersion", "publishProfileOperation",
  "publishProfileRegistration", "publishProfileRegistry", "qualifyStoppedProtectedSettingsUpgrade",
  "readAuthorityRestore", "readDuoReenrolCommitProfileIds", "readIncompleteProfileRegistration",
  "readInstallationContext", "readPendingLogoutProfileIds", "readProfileOperations",
  "readProfileRegistration", "readProfileRegistry", "readStartupProfileIds",
  "readStoppedControlCredentialInventorySource", "reclassifyIncompleteProfileAsDraft", "release",
  "requiresFlatStoreMigration", "resumeProfileAuthorityRestore", "retainSourceClosure",
  "sealStoppedEvidenceSchemaConversion", "settleAuthorityRestore", "startCleanFlatStore",
  "stoppedRestoreProjection", "stoppedStagedAuthority", "stoppedUpgradeLogout",
  "upgradeBrowserRoots", "verifiedReadOnlyCopy", "verifiedReadOnlyCopyAsync",
  "withDashboardReadProof", "withDashboardRegistryProof", "withStatePaths",
];
const STATICS = [
  "acquireDashboard", "acquireInitial", "acquireMachine",
  "acquireStoppedMachineControlMaintenance", "acquireWorker", "forFixedLayoutProfile",
  "forReadLane", "forStoppedControlInventory", "fromInstallationLease",
  "syntheticFixture", "syntheticRoots",
];
const EXPORTS = [
  "ProfileFlatStoreMigrationError", "ReadLaneWriteRefusedError", "RuntimeAdmission",
  "acquireExclusiveRuntimeAdmission", "acquireInitialRuntimeAdmission", "acquireRecoveryRuntimeRestore",
  "acquireSharedRuntimeAdmission",
];

function membersOf(kind: "accessor" | "method"): string[] {
  return Object.entries(Object.getOwnPropertyDescriptors(RuntimeAdmission.prototype))
    .filter(([name, descriptor]) => name !== "constructor" && (descriptor.get === undefined ? "method" : "accessor") === kind)
    .map(([name]) => name).sort();
}

it("keeps the exact instance members of an issued admission", () => {
  assert.deepEqual(membersOf("accessor"), ACCESSORS);
  assert.deepEqual(membersOf("method"), METHODS);
  for (const name of METHODS) assert.equal(typeof Reflect.get(RuntimeAdmission.prototype, name), "function", name);
});

it("keeps the exact static issuers", () => {
  const statics = Object.getOwnPropertyNames(RuntimeAdmission).filter(name => !["length", "name", "prototype"].includes(name)).sort();
  assert.deepEqual(statics, STATICS);
  for (const name of STATICS) assert.equal(typeof Reflect.get(RuntimeAdmission, name), "function", name);
});

it("keeps the module's runtime exports and a frozen prototype", () => {
  assert.deepEqual(Object.keys(admissionModule).sort(), EXPORTS);
  assert.ok(Object.isFrozen(RuntimeAdmission.prototype));
});
