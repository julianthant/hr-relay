import { join } from "node:path";
import type { Clock } from "../../../rules/time/clock.js";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import type { OfflineMaintenanceOperation } from "../admission/lifetime-lock.js";
import { createCredentialStore } from "../configuration/credential-store.js";
import { OfflineAuthorityRestoreService } from "../sqlite/offline-restore.js";
import { assertMaintenanceCustodyAvailable } from "./custody-availability.js";
import type { ProfileBrowserClosure } from "./profile-inventory.js";

type PersonRestoreDependencies = Readonly<{
  profileBrowserClosure: ProfileBrowserClosure;
  rebuildStagedProjections: (stateRoot: string, appVersion: string, clock: Clock, admission: RuntimeAdmission) =>
    (stagedPath: string, restoreAdmission: OfflineMaintenanceOperation) => Promise<void>;
}>;

export async function restoreNewestPersonBackup(dependencies: PersonRestoreDependencies, admission: RuntimeAdmission, operation: OfflineMaintenanceOperation, clock: Clock) {
  const { profileBrowserClosure, rebuildStagedProjections } = dependencies;
  admission.machine.assertOfflineMaintenance(operation);
  assertMaintenanceCustodyAvailable("restore");
  const context = admission.readInstallationContext(); if (context === undefined) throw new Error("automatic-repair-installation-required");
  const credentials = createCredentialStore({ admission, stateRoot: admission.stateRoot });
  const service = new OfflineAuthorityRestoreService(profileBrowserClosure, admission, { authorityPath: join(admission.stateRoot, "state.db"),
    suspectDirectory: join(admission.stateRoot, "backups", "suspects"), busyTimeoutMs: 250,
    processLockRoot: join(context.workspace, rebuildRuntimeIsolation.processLockRoot) },
    rebuildStagedProjections(admission.stateRoot, "startup", clock, admission), clock, undefined, credentials);
  return service.restoreNewest(operation);
}
