import type { InstallationLocator } from "./installation-locator.js";

export type RuntimeLocator = InstallationLocator;
export { requireStoppedControlProfileInventory, type StoppedControlProfileInventory } from "./installation/control-upgrade-inventory.js";
export { controlUpgradeReceiptSchema, controlUpgradeStep, type ControlUpgradeEvent, type ControlUpgradePhase } from "./installation/control-upgrade-receipt.js";
export {
  acquireInstallation, assertInstallationLease, assertStoppedMachineMaintenance, acquireStoppedProfileControlUpgrade,
  consumeFixedLayoutPublication, fixedLayoutBindings, prepareFixedLayoutPublication, recoverFixedLayoutPublication,
  inspectFlatOfflineRunMaintenance,
  type ExclusiveInstallationLease, type InstallationLease, type StoppedControlInspection, type StoppedProfileControlUpgradeAdmission,
  type ExistingAuthorityEvidence, type FreshInitializationWitness, type FixedLayoutPublication,
} from "./installation-runtime.js";
export { readProfilePublicationRegistry, type ProfilePublicationRead, PROFILE_CUSTODY_PROOF } from "./installation-registry.js";
export {
  withDefaultLayoutSource,
  type AuthorityRestoreEvent, type AuthorityRestoreInput, type AuthorityRestoreStage, type AuthorityRestoreTransition,
  type AuthorityRestoreVerifier, type ProfileRestoreContext, type RuntimePair,
} from "./installation-locator.js";
