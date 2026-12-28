import assert from "node:assert/strict";
import { it } from "vitest";
import * as admissionModule from "../../../../src/backend/storage/admission/admission.js";

const { RuntimeAdmission } = admissionModule;

const ACCESSORS = [
  "artifactRoot", "lifetime", "locator", "profileBinding", "stateRoot",
];
const METHODS = [
  "assertLive", "assertProfileRuntime", "assertReadable",
  "assertWritable", "readInstallationContext", "readProfileRegistry",
  "release", "retainSourceClosure",
];
const FACETS = {
  checks: [
    "assertArtifactRoot", "assertAuthorityDatabase", "assertAuthorityOpenMode",
    "assertCheckpointOnlyDatabase", "assertCredentialRead", "assertExclusive",
    "assertProfileInitialization", "assertReadOnlyAuthorityDatabase", "assertStateRoot",
    "assertStorageRootsSafe", "isFlatBackup", "isInstallation",
    "isProfileInitialization", "observeDashboardReadCustody", "withStatePaths",
  ],
  machine: [
    "abortUnpublishedProfile", "acquireOfflineMaintenance", "assertColdPendingLogout",
    "assertFixedProcessLockRoot", "assertOfflineMaintenance", "assertProfileAccountDeletionArchiveClear",
    "beginOfflineMaintenance",
    "beginProfileSignUp", "beginStoppedMachineControlUpgrade", "deleteProfileAccount",
    "firstDuoOperation", "fixedLayoutBindings", "maintenanceOperation", "prepareFixedLayoutPublication", "prepareProfileAccountDeletion",
    "publishProfileOperation", "publishProfileRegistry", "readProfileOperations",
    "readStartupProfileIds", "requiresFlatStoreMigration", "withDashboardReadProof",
    "withDashboardRegistryProof",
  ],
  browserRegistry: [
    "assertAutomaticRestoreBrowserRegistry", "assertBrowserRegistryCleanup", "assertBrowserRegistryCustody",
    "assertBrowserRegistryLaunch", "assertBrowserRegistryMaintenance", "captureBrowserRegistryContext",
    "hasCurrentBrowserRegistry",
  ],
  profiles: [
    "admitProfile", "admitProfileAbort", "admitProfilePublication",
    "admitProfileSettlement", "admitSeededProfile", "admitStoppedProfile", "admitStoppedProfileBackup",
    "admitStoppedProfileRepair", "admitStoppedProfileSettingsUpgrade", "assertCanonicalCredentialCreation",
    "assertCanonicalCredentialErasure", "assertSeededPreview", "assertStoppedStartupRecoveryDatabase", "assertStoppedStartupRegistrationInspection",
    "captureStartupRegistrationProofs", "publishProfileRegistration", "readDuoReenrolCommitProfileIds",
    "readPendingLogoutProfileIds", "readProfileRegistration",
  ],
  logout: [
    "assertPendingLogoutCompletionOwner", "assertPendingLogoutInspectionDatabase", "assertPendingLogoutNativeClose",
    "assertPendingLogoutPublicationOwner", "assertPendingLogoutSettlementDatabase", "capturePendingLogoutSnapshot",
    "commitPendingLogoutSettlement", "completePendingLogout", "forStoppedLogoutSettlement",
  ],
  upgrade: [
    "assertAuthorityBackupSource", "assertAuthorityBackupWrite", "assertEvidenceSchemaConversion",
    "assertProfileMigration", "assertReadyStoppedProfileLayoutOwner", "assertReadyStoppedProfileUpgradeOwner",
    "assertStartupUpgradeLease", "assertStoppedAuthorityBackup", "assertStoppedProfileUpgrade",
    "assertStoppedProtectedSettingsUpgrade", "assertStoppedProtectedSettingsWrite", "authorityBackupExpectedSource",
    "completeStartupUpgradeLogout", "flatBackupTiming", "forStartupProfileUpgrade",
    "forStoppedProfileLayout", "forStoppedProfileUpgrade", "preservesUnfinishedProfileState",
    "profileMaintenanceSchemaVersion", "qualifyStoppedProtectedSettingsUpgrade", "sealStoppedEvidenceSchemaConversion",
    "stoppedUpgradeLogout",
  ],
  restore: [
    "assertAuthorityRestoreCurrent", "beginAuthorityRestore", "captureProfileRestore",
    "hasCapturedAuthorityRestore", "readAuthorityRestore", "resumeProfileAuthorityRestore",
    "settleAuthorityRestore",
  ],
  stopped: [
    "assertFixedLayoutDatabase", "assertProfileRestoreOwner", "assertStoppedIncompleteProfileInventory",
    "assertStoppedProfile", "assertStoppedRestoreProjection", "fixedLayoutActivation",
    "forStoppedFlatBackup", "forStoppedIncompleteProfileInventory", "forStoppedMaintenance",
    "readIncompleteProfileRegistration", "readStoppedControlCredentialInventorySource", "reclaimBeforeInventory", "reclassifyIncompleteProfileAsDraft",
    "startCleanFlatStore", "stoppedRestoreProjection", "stoppedStagedAuthority",
    "upgradeBrowserRoots",
  ],
  copies: [
    "verifiedReadOnlyCopy", "verifiedReadOnlyCopyAsync",
  ],
};
const STATICS = [
  "acquireDashboard", "acquireInitial", "acquireMachine",
  "acquireStoppedMachineControlMaintenance", "acquireWorker", "convertStoppedMachineControl", "forFixedLayoutProfile",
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

it("keeps the exact facet members of an issued admission", () => {
  const admission = RuntimeAdmission.issue.syntheticFixture(":memory:");
  try {
    assert.deepEqual(Object.getOwnPropertyNames(admission).sort(), Object.keys(FACETS).sort());
    assert.deepEqual(Object.keys(admission), []);
    for (const [facet, members] of Object.entries(FACETS)) {
      const value: unknown = Reflect.get(admission, facet);
      assert.ok(typeof value === "object" && value !== null && Object.isFrozen(value), facet);
      assert.deepEqual(Object.getOwnPropertyNames(value).sort(), members, facet);
      assert.deepEqual(Object.keys(value).sort(), members, facet);
      for (const name of members) assert.equal(typeof Reflect.get(value, name), "function", `${facet}.${name}`);
    }
  } finally { admission.release(); }
});

it("keeps the exact static issuers on the issue facet", () => {
  const statics = Object.getOwnPropertyNames(RuntimeAdmission).filter(name => !["length", "name", "prototype"].includes(name)).sort();
  assert.deepEqual(statics, ["issue"]);
  assert.deepEqual(Object.keys(RuntimeAdmission.issue).sort(), STATICS);
  for (const name of STATICS) assert.equal(typeof Reflect.get(RuntimeAdmission.issue, name), "function", name);
});

it("keeps the module's runtime exports and a frozen prototype", () => {
  assert.deepEqual(Object.keys(admissionModule).sort(), EXPORTS);
  assert.ok(Object.isFrozen(RuntimeAdmission.prototype));
});
