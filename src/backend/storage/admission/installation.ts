import { join } from "node:path";
import { CONTROL, readLocator, type InstallationLocator } from "./installation-locator.js";
import { offlineMaintenanceWorkspace, type OfflineMaintenanceOperation } from "./lifetime-lock.js";

export function readOfflineMaintenanceArtifactRoot(operation: OfflineMaintenanceOperation): string {
  const workspace = offlineMaintenanceWorkspace(operation);
  return readLocator(join(workspace, CONTROL), workspace).artifactRoot;
}

export type RuntimeLocator = InstallationLocator;
export { requireStoppedControlProfileInventory, type StoppedControlProfileInventory } from "./installation/control-upgrade-inventory.js";
export { controlUpgradeReceiptSchema, controlUpgradeStep, type ControlUpgradeEvent, type ControlUpgradePhase } from "./installation/control-upgrade-receipt.js";
export {
  acquireInstallation, assertInstallationLease, assertStoppedMachineMaintenance, acquireStoppedProfileControlUpgrade,
  fixedLayoutBindings, prepareFixedLayoutPublication, recoverFixedLayoutPublication,
  inspectFlatOfflineRunMaintenance,
  type ExclusiveInstallationLease, type InstallationLease, type StoppedControlInspection, type StoppedProfileControlUpgradeAdmission,
  type ExistingAuthorityEvidence, type FreshInitializationWitness, type FixedLayoutPublication,
} from "./installation-runtime.js";
export { captureProfileRegistryCheck, readProfilePublicationRegistry, type ProfilePublicationRead } from "./installation-registry.js";
export {
  withDefaultLayoutSource,
  type AuthorityRestoreEvent, type AuthorityRestoreInput, type AuthorityRestoreStage, type AuthorityRestoreTransition,
  type AuthorityRestoreVerifier, type ProfileRestoreContext, type RuntimePair,
} from "./installation-locator.js";
