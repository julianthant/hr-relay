import { join } from "node:path";
import type { InstallationLease } from "./installation.js";
import { RuntimeLifetimeLock, type OfflineMaintenanceOperation } from "./lifetime-lock.js";
import { assertIssuedInstallationLease, assertRestoreHeld } from "./stopped-lease-checks.js";
import { inspectFlatOfflineRunMaintenance as inspectFlatCustody } from "./flat-worker-custody.js";
import { CONTROL, equalLocator, fail, readLocator } from "./installation-locator.js";

export {
  AUTHORITY_RESTORE_EVENTS, AuthorityRestoreInputSchema, AuthorityRestoreJournalSchema, authorityRestoreStageOf,
  authorityRestoreTransition, readAuthorityRestoreJournal, RUNTIME_ROOT_AUTHORITY_ENTRY_NAMES, CONTROL,
} from "./installation-locator.js";

export function assertInstallationLease(value: Parameters<typeof assertIssuedInstallationLease>[0]): asserts value is InstallationLease {
  assertIssuedInstallationLease(value);
}

export function inspectFlatOfflineRunMaintenance(workspacePath: string) {
  return inspectFlatCustody(workspacePath, readLocator);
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
