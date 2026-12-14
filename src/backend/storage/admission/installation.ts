import type { InstallationLocator } from "./installation-locator.js";

export type RuntimeLocator = InstallationLocator;
export { requireStoppedControlProfileInventory, type StoppedControlProfileInventory } from "./installation/control-upgrade-inventory.js";
export { controlUpgradeReceiptSchema, controlUpgradeStep, type ControlUpgradeEvent, type ControlUpgradePhase } from "./installation/control-upgrade-receipt.js";
export * from "./installation-runtime.js";
export { readProfilePublicationRegistry, type ProfilePublicationRead, PROFILE_CUSTODY_PROOF } from "./installation-registry.js";
export {
  AUTHORITY_RESTORE_EVENTS, AuthorityRestoreInputSchema, AuthorityRestoreJournalSchema, authorityRestoreStageOf,
  authorityRestoreTransition, readAuthorityRestoreJournal, withDefaultLayoutSource, RUNTIME_ROOT_AUTHORITY_ENTRY_NAMES,
  type AuthorityRestoreEvent, type AuthorityRestoreInput, type AuthorityRestoreStage, type AuthorityRestoreTransition,
  type AuthorityRestoreVerifier, type ProfileRestoreContext, type RuntimePair,
} from "./installation-locator.js";
