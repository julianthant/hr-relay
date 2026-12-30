import { z } from "zod";
import { join } from "node:path";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { checkRestoreInput, JournalSchema, restoreJournalFormat } from "./installation/authority-restore-evidence.js";
import { fail, readStrict } from "./installation/control-files.js";
import { epochsOf, equalLocator, rawLocator, type InstallationLocator } from "./installation/locator-records.js";
import type { InstallationLease } from "./installation.js";
import { RuntimeLifetimeLock, type OfflineMaintenanceOperation } from "./lifetime-lock.js";
import { assertIssuedInstallationLease, assertRestoreHeld } from "./stopped-lease-checks.js";
import { lstatMaybe } from "./process-root.js";
import {
  assertKnownDefaults, checkMarker, CONTROL, FENCE, fixedLockRoot, type RuntimePair
} from "./installation/root-ownership.js";

export {
  AUTHORITY_RESTORE_EVENTS, AuthorityRestoreInputSchema, AuthorityRestoreJournalSchema, authorityRestoreStageOf,
  authorityRestoreTransition, readAuthorityRestoreJournal,
  type AuthorityRestoreEvent, type AuthorityRestoreInput, type AuthorityRestoreStage, type AuthorityRestoreTransition,
  type AuthorityRestoreVerifier, type ProfileRestoreContext,
} from "./installation/authority-restore-evidence.js";
export { withDefaultLayoutSource } from "./installation/locator-records.js";
export { RUNTIME_ROOT_AUTHORITY_ENTRY_NAMES } from "./installation/root-ownership.js";

export type { InstallationLocator };
export { CONTROL, equalLocator, fail, fixedLockRoot, type RuntimePair };

export function readLocator(control: string, workspace: string,
  restoreRecovery?: { operationId: string; assertHeld(): void }): InstallationLocator {
  const locator = rawLocator(control, workspace);
  if (lstatMaybe(join(control, "journal.json"))) {
    const path = join(control, "journal.json");
    const journal = restoreRecovery ? restoreJournalFormat(locator).parse(readStrict(path, z.unknown())) : readStrict(path, JournalSchema);
    if (journal.phase !== "restoring" || restoreRecovery === undefined
      || journal.restore.operationId !== restoreRecovery.operationId || journal.installationId !== locator.installationId
      || canonicalJsonStringify(journal.source) !== canonicalJsonStringify(locator)) fail(`unfinished ${journal.phase} operation; exact offline restore recovery required`);
    restoreRecovery.assertHeld();
    checkRestoreInput(locator, journal.restore);
  } else if (restoreRecovery !== undefined) fail("restore-recovery-journal-missing");
  assertLocatorRootOwnership(workspace, locator);
  return locator;
}

export function assertLocatorRootOwnership(workspace: string, locator: InstallationLocator,
  rawCheck?: Readonly<{ control: string; mismatch: string }>): void {
  if (rawCheck !== undefined && !equalLocator(rawLocator(rawCheck.control, workspace), locator)) fail(rawCheck.mismatch);
  assertKnownDefaults(workspace, locator);
  if (locator.generation !== 0) fail("fixed-layout-generation-unsupported");
  const epochs = epochsOf(locator);
  checkMarker(locator.stateRoot, { installationId: locator.installationId, workspace, role: "state", generation: epochs.state });
  checkMarker(locator.artifactRoot, { installationId: locator.installationId, workspace, role: "artifact", generation: epochs.artifact });
  if (lstatMaybe(join(locator.stateRoot, FENCE)) || lstatMaybe(join(locator.artifactRoot, FENCE))) fail("locator points to a fenced source");
}

export function assertStoppedMachineMaintenance(lease: InstallationLease, restore: OfflineMaintenanceOperation): void {
  assertIssuedInstallationLease(lease);
  if (lease.mode !== "exclusive") fail("profile-control-upgrade-runtime-active");
  const workspace = lease.readInstallationContext().workspace;
  assertRestoreHeld(workspace, restore);
  if (!(lease.lifetime instanceof RuntimeLifetimeLock)) fail("offline-maintenance-exclusive-root-required");
  lease.lifetime.assertOfflineMaintenance(restore, workspace);
  if (!equalLocator(readLocator(join(workspace, CONTROL), workspace), lease.locator)) fail("profile-control-upgrade-locator-changed");
}
