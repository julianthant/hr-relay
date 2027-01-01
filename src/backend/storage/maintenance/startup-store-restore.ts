import { lstatSync } from "node:fs";
import { join } from "node:path";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import type { Clock } from "../../../rules/time/clock.js";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import { admitLostStore } from "../admission/lost-store.js";
import { inspectStartupStore, StoreWitnessRefused } from "../admission/stopped-store-witness.js";
import { acquireRecoveryRuntimeRestore, type RuntimeAdmission } from "../admission/admission.js";
import { readAuthorityRestoreJournal } from "../admission/installation-recovery.js";
import type { OfflineMaintenanceOperation, RuntimeLifetimeLock } from "../admission/lifetime-lock.js";
import { createCredentialStore } from "../configuration/credential-store.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../source-closure.js";
import { AuthorityDatabase } from "../sqlite/authority-database.js";
import { OfflineAuthorityRestoreService, resumeAutomaticAuthorityRestore } from "../sqlite/offline-restore.js";
import { assertMaintenanceCustodyAvailable } from "./custody-availability.js";
import type { StartupContext, StartupPersonStoreDependencies } from "./startup-standing.js";

export class StartupProjectionRepairError extends Error {
  readonly code = "STORAGE_PROFILE_PROJECTION_REPAIR_FAILED";
  constructor(cause: unknown) { super(ERROR_CATALOG.STORAGE_PROFILE_PROJECTION_REPAIR_FAILED.text, { cause }); this.name = "StartupProjectionRepairError"; }
}

export async function resumePendingAutomaticRestore(dependencies: StartupPersonStoreDependencies, workspace: string, lifetime: RuntimeLifetimeLock): Promise<void> {
  const { profileBrowserClosure } = dependencies;
  lifetime.assertExclusiveWorkspaceTarget(workspace);
  const path = join(workspace, ".tracker", "control", "journal.json");
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  assertMaintenanceCustodyAvailable("restore");
  const operation = lifetime.beginOfflineMaintenance(workspace);
  let admission: RuntimeAdmission | undefined;
  try {
    lifetime.assertOfflineMaintenance(operation, workspace);
    const pending = readAuthorityRestoreJournal(workspace, "stopped");
    if (!pending) throw new Error("restore-recovery-journal-missing");
    admission = acquireRecoveryRuntimeRestore(workspace, lifetime, pending.restore.operationId, operation).admission;
    await resumeAutomaticAuthorityRestore({ browserClosure: profileBrowserClosure, admission, operationId: pending.restore.operationId,
      processLockRoot: join(workspace, rebuildRuntimeIsolation.processLockRoot), restoreAdmission: operation });
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) throw retainAuthoritySourceClosure([error], { admission, restore: operation });
    try { operation.release(); admission?.release(); } catch (cleanup) { throw retainAuthoritySourceClosure([error, cleanup], { admission, restore: operation }); }
    throw error;
  }
  operation.release(); admission.release();
}

export async function repairRegisteredPerson({ dependencies, workspace, lifetime, clock }: StartupContext, profileId: string, inspection: unknown): Promise<void> {
  const { withStoppedMachineStorage } = dependencies;
  lifetime.assertHeld(); assertMaintenanceCustodyAvailable("restore");
  const classification = await withStoppedMachineStorage(workspace, lifetime, async machine => AuthorityDatabase.stopped.classifyStartupFailure(machine, profileId));
  if (classification.kind === "version-skew") throw classification.error;
  if (classification.kind === "intact") throw inspection;
  if (classification.kind === "missing-run-search-projection") {
    try {
      await withStoppedMachineStorage(workspace, lifetime, async (machine, owned) => {
        const operation = machine.machine.maintenanceOperation(), admission = machine.profiles.admitStoppedProfileRepair(profileId, operation);
        owned.push(admission);
        AuthorityDatabase.stopped.repairMissingRunSearchProjection(admission, operation, clock);
      });
      await withStoppedMachineStorage(workspace, lifetime, async machine => inspectStartupStore(machine, profileId, AuthorityDatabase.stopped.inspectRegisteredPersonAtStartup(machine, profileId)));
    } catch (error) {
      if (hasUnprovedSourceClosure(error) || error instanceof StoreWitnessRefused) throw error;
      throw new StartupProjectionRepairError(error);
    }
    return;
  }
  await withStoppedMachineStorage(workspace, lifetime, async (machine, owned) => {
    const operation = machine.machine.maintenanceOperation(), admission = admitLostStore(machine, profileId, operation);
    owned.push(admission);
    await restoreNewestPersonBackup(dependencies, admission, operation, clock);
  });
}

export async function restoreNewestPersonBackup(dependencies: StartupPersonStoreDependencies, admission: RuntimeAdmission, operation: OfflineMaintenanceOperation, clock: Clock) {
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

export function repairBeforeStartupConversion({ dependencies, clock }: StartupContext) {
  return (admission: RuntimeAdmission, operation: OfflineMaintenanceOperation) =>
    restoreNewestPersonBackup(dependencies, admission, operation, clock);
}
