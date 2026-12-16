import { join } from "node:path";
import type { Clock } from "../../../rules/time/clock.js";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import type { OfflineMaintenanceOperation, RuntimeLifetimeLock } from "../admission/lifetime-lock.js";
import { createBrowserRoots } from "../browser-roots.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../source-closure.js";
import { AuthorityDatabase } from "../sqlite/authority-database.js";
import { probeRestoreProfileBrowsersClosed, type ProfileBrowserClosure } from "./profile-inventory.js";

type CrashRecoveryDependencies = Readonly<{
  withStoppedMachineStorage: <Result>(workspace: string, lifetime: RuntimeLifetimeLock,
    work: (machine: RuntimeAdmission, owned: RuntimeAdmission[]) => Promise<Result>) => Promise<Result>;
  profileBrowserClosure: ProfileBrowserClosure;
  openStoppedStartupRecovery: (machine: RuntimeAdmission, admission: RuntimeAdmission, clock: Clock) => AuthorityDatabase;
  reconcileStoppedStartupCrash: (input: { machine: RuntimeAdmission; admission: RuntimeAdmission; database: AuthorityDatabase;
    clock: Clock; lock: RuntimeLifetimeLock }) => void;
  StartupCrashRecoveryRefusedError: new (cause: unknown) => Error;
}>;

function browserRootsClosed(admission: RuntimeAdmission): boolean {
  if (admission.restore.hasCapturedAuthorityRestore() || !admission.browserRegistry.hasCurrentBrowserRegistry()) return false;
  const { profileId } = admission.browserRegistry.captureBrowserRegistryContext();
  return profileId !== null && createBrowserRoots(admission).inventory().roots
    .every(row => row.profileId !== profileId || row.native === undefined && row.launch.state === "closed");
}

function startupRecoveryIdle(owner: RuntimeAdmission, operation: OfflineMaintenanceOperation, clock: Clock): boolean {
  const admission = owner.stopped.forStoppedMaintenance(operation);
  let retain = false;
  try { return AuthorityDatabase.stopped.startupRecoveryIdle(admission, clock) && browserRootsClosed(admission); }
  catch (error) {
    retain = hasUnprovedSourceClosure(error);
    throw error;
  } finally { if (!retain && admission !== owner) admission.release(); }
}

export async function recoverRegisteredPersonCrash(dependencies: CrashRecoveryDependencies,
  { workspace, lifetime, profileId, clock }: Readonly<{ workspace: string; lifetime: RuntimeLifetimeLock; profileId: string; clock: Clock }>): Promise<void> {
  const { withStoppedMachineStorage, profileBrowserClosure, openStoppedStartupRecovery, reconcileStoppedStartupCrash, StartupCrashRecoveryRefusedError } = dependencies;
  await withStoppedMachineStorage(workspace, lifetime, async (machine, owned) => {
    const operation = machine.machine.maintenanceOperation();
    const admission = machine.profiles.admitStoppedProfileRepair(profileId, operation); owned.push(admission);
    let database: AuthorityDatabase | undefined, primary: { error: unknown } | undefined;
    try {
      if (startupRecoveryIdle(admission, operation, clock)) return;
      await probeRestoreProfileBrowsersClosed(admission, join(workspace, rebuildRuntimeIsolation.processLockRoot), operation, { clock, browserClosure: profileBrowserClosure });
      database = openStoppedStartupRecovery(machine, admission, clock);
      reconcileStoppedStartupCrash({ machine, admission, database, clock, lock: lifetime });
    } catch (error) { primary = { error }; }
    if (primary !== undefined && hasUnprovedSourceClosure(primary.error)) throw retainAuthoritySourceClosure([primary.error], { admission, ...(database === undefined ? {} : { database }) });
    try { database?.close(); } catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { admission, ...(database === undefined ? {} : { database }) }); }
    if (primary !== undefined) throw primary.error instanceof StartupCrashRecoveryRefusedError ? primary.error : new StartupCrashRecoveryRefusedError(primary.error);
  });
}
