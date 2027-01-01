import { existsSync } from "node:fs";
import { join } from "node:path";
import type { HostConfigFacts } from "../../../models/config/host-display.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { bindErrorOrigin } from "../../../models/failures/error-origins.js";
import { systemClock, type Clock } from "../../../rules/time/clock.js";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import type { StartupRegistrationProof } from "../admission/admission.js";
import { acquireEntrypointAdmission } from "../admission/bootstrap-admission.js";
import type { RuntimeLifetimeLock } from "../admission/lifetime-lock.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../source-closure.js";
import { AuthorityDatabase } from "../sqlite/authority-database.js";
import { withReusableReadonlyAuthoritySnapshots } from "../sqlite/readonly-authority-snapshot.js";
import { permitAccountDeletionRecovery, takeInterruptedAccountDeletion, type InterruptedAccountDeletion } from "./interrupted-account-deletion.js";
import { accountDeletionWithdrawalDecided, deletionLogoutRolledBack, isAccountDeletionRefusal, refuseUnsettledAccountDeletion, settleInterruptedAccountDeletion } from "./startup-account-deletion.js";
import { recoverRegisteredPersonCrash } from "./startup-person-crash-recovery.js";
import {
  AutomaticPersonRepairRefusedError, RegisteredPersonUpgradeRefusedError, buildVersion,
  isStartupProfileHeld, startupStandingForProfile, startupStandingsFor, advanceStartupStanding,
  isStartupHeld, startupHolds, machineWideStartupFailure, heldStepCode, logHeldPerson, type StartupContext,
  type StartupRun, type StartupPersonStoreDependencies
} from "./startup-standing.js";
import { prepareStartupUpgrades, inspectAndUpgradeRegisteredPersonStores } from "./startup-store-repair.js";
import { prepareLayout } from "./startup-layout.js";
import { resumePendingAutomaticRestore, restoreNewestPersonBackup } from "./startup-store-restore.js";

export class RuntimeCustodyUncertainError extends AggregateError {
  readonly code = "RUNTIME_CUSTODY_UNCERTAIN";
  constructor(causes: readonly unknown[]) {
    super(causes, ERROR_CATALOG.RUNTIME_CUSTODY_UNCERTAIN.text, { cause: causes[0] });
    this.name = "RuntimeCustodyUncertainError";
  }
}
bindErrorOrigin(RuntimeCustodyUncertainError, "runtime-custody-uncertain");

export { isAccountDeletionRefusal } from "./startup-account-deletion.js";
export { AutomaticPersonRepairRefusedError, RegisteredPersonUpgradeRefusedError, buildVersion, isStartupProfileHeld, startupStandingForProfile };
export { StartupProjectionRepairError } from "./startup-store-restore.js";

async function resumeLogouts({ dependencies: { composeProfileRuntime }, workspace, lifetime, clock, hostFacts, standings }: StartupRun, interrupted: InterruptedAccountDeletion | undefined) {
  const logoutMachine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  let logoutRuntime: ReturnType<typeof composeProfileRuntime> | undefined;
  let withdrawal: { error: Error } | undefined;
  let logoutFailure: { error: unknown } | undefined;
  try {
    logoutRuntime = composeProfileRuntime({ admission: logoutMachine, hostFacts, clock });
    for (const operation of logoutRuntime.storage.settlement.logoutOperations()) {
      if (operation.phase === "complete" || isStartupHeld(standings, operation.profileId)) continue;
      if (interrupted?.intent.operationId === operation.operationId && deletionLogoutRolledBack(logoutMachine, interrupted)) {
        withdrawal = { error: new Error("account-deletion-logout-rolled-back") };
        continue;
      }
      logoutRuntime.storage.settlement.resumeLogout(operation.operationId);
      await logoutRuntime.logout.awaitClosurePreparation(operation.profileId);
      logoutRuntime.storage.settlement.resumeLogout(operation.operationId);
    }
  } catch (error) { logoutFailure = { error }; }
  if (logoutFailure !== undefined && hasUnprovedSourceClosure(logoutFailure.error)) throw retainAuthoritySourceClosure([logoutFailure.error], { admission: { logoutMachine, logoutRuntime } });
  try { await logoutRuntime?.logout.close(); logoutMachine.release(); }
  catch (error) { throw retainAuthoritySourceClosure(logoutFailure === undefined ? [error] : [logoutFailure.error, error], { admission: { logoutMachine, logoutRuntime } }); }
  if (logoutFailure !== undefined) throw logoutFailure.error;
  return withdrawal;
}

async function recoverOnboarding({ dependencies: { createProfileSession }, workspace, lifetime, clock }: StartupContext,
  registrationProofs: readonly StartupRegistrationProof[]) {
  const recoveryMachine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  let recovery: ReturnType<typeof createProfileSession> | undefined;
  let recoveryFailure: { error: unknown } | undefined;
  try {
    recovery = createProfileSession({ machineRoot: recoveryMachine.stateRoot, admission: recoveryMachine, clock });
    await recovery.recoverOnboarding({ deferActivation: true, finishOnly: true, registrationProofs });
  }
  catch (error) { recoveryFailure = { error }; }
  if (recoveryFailure !== undefined && hasUnprovedSourceClosure(recoveryFailure.error)) throw retainAuthoritySourceClosure([recoveryFailure.error], { admission: { recoveryMachine, recovery } });
  try { await recovery?.closeOnboarding(); recovery?.close(); recoveryMachine.release(); }
  catch (error) { throw retainAuthoritySourceClosure(recoveryFailure === undefined ? [error] : [recoveryFailure.error, error], { admission: { recoveryMachine, recovery } }); }
  if (recoveryFailure !== undefined) throw recoveryFailure.error;
}

function reconcileReenrolment(context: StartupRun) {
  const { dependencies: { createProfileSession }, workspace, lifetime, clock, standings } = context;
  const commitMachine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  let commits: ReturnType<typeof createProfileSession> | undefined;
  let commitFailure: { error: unknown } | undefined;
  try {
    commits = createProfileSession({ machineRoot: commitMachine.stateRoot, admission: commitMachine, clock });
    for (const unproved of commits.reconcileDuoReenrolCommits()) {
      advanceStartupStanding(standings, unproved.profileId, { type: "step-failed", step: "duo-reenrol", code: unproved.error.code, cause: unproved.error });
      logHeldPerson(context, unproved.error, "profile-startup-duo-reenrol");
    }
  } catch (error) { commitFailure = { error }; }
  if (commitFailure !== undefined && hasUnprovedSourceClosure(commitFailure.error)) throw retainAuthoritySourceClosure([commitFailure.error], { admission: { commitMachine, commits } });
  try { commits?.close(); commitMachine.release(); }
  catch (error) { throw retainAuthoritySourceClosure(commitFailure === undefined ? [error] : [commitFailure.error, error], { admission: { commitMachine, commits } }); }
  if (commitFailure !== undefined) throw commitFailure.error;
}

async function resumeSessions(context: StartupRun) {
  const { dependencies: { withStoppedMachineStorage }, workspace, lifetime } = context;
  const { registrationProofs, readyReenrolCommits } = await withStoppedMachineStorage(workspace, lifetime, async machine => {
    if (machine.machine.requiresFlatStoreMigration()) return { registrationProofs: undefined, readyReenrolCommits: [] };
    const registrationProofs = await machine.profiles.captureStartupRegistrationProofs();
    const readyReenrolCommits = registrationProofs.length === 0 ? machine.profiles.readDuoReenrolCommitProfileIds() : undefined;
    return { registrationProofs, readyReenrolCommits };
  });
  if (registrationProofs !== undefined && registrationProofs.length !== 0) {
    await recoverOnboarding(context, registrationProofs);
  }
  const reenrolCommits = readyReenrolCommits ?? await withStoppedMachineStorage(workspace, lifetime, async machine =>
    machine.machine.requiresFlatStoreMigration() ? [] : machine.profiles.readDuoReenrolCommitProfileIds());
  if (reenrolCommits.length !== 0) reconcileReenrolment(context);
}

async function upgradeSettings(context: StartupRun) {
  const { dependencies, workspace, lifetime, clock, standings } = context;
  const { withStoppedMachineStorage, profileBrowserClosure, readableWorkflowDescriptors } = dependencies;
  let upgradeStarted = false;
  try {
    return await withStoppedMachineStorage(workspace, lifetime, async (machine, owned) => {
      if (machine.machine.requiresFlatStoreMigration()) return [];
      const pending = new Set(machine.profiles.readPendingLogoutProfileIds());
      const registered = machine.readProfileRegistry().profiles.filter(row => row.lifecycle === "ready"
        && !pending.has(row.profileId) && !isStartupHeld(standings, row.profileId)).map(row => row.profileId);
      upgradeStarted = true;
      const { upgradeProtectedSettings } = await import("./protected-settings-upgrade.js");
      const operation = machine.machine.maintenanceOperation(), processLockRoot = join(workspace, rebuildRuntimeIsolation.processLockRoot);
      for (const profileId of registered) {
        const person = machine.readProfileRegistry().profiles.find(row => row.profileId === profileId);
        if (person === undefined) throw new Error("protected-settings-upgrade-profile-missing");
        if (person.credentialState !== "saved") continue;
        try {
          const admission = machine.profiles.admitStoppedProfileSettingsUpgrade(profileId, operation); owned.push(admission);
          await withReusableReadonlyAuthoritySnapshots(() => upgradeProtectedSettings(
            admission, profileBrowserClosure, operation, { clock, processLockRoot, descriptors: readableWorkflowDescriptors() }));
          AuthorityDatabase.stopped.sealStartupEvidencePlan(machine, profileId, dependencies.startupBuild());
        } catch (error) {
          if (hasUnprovedSourceClosure(error)) throw error;
          advanceStartupStanding(standings, profileId, { type: "step-failed", step: "settings-upgrade", code: heldStepCode(error), cause: error });
          logHeldPerson(context, error, "profile-startup-settings-upgrade");
          continue;
        }
        advanceStartupStanding(standings, profileId, { type: "settings-upgraded" });
      }
      return registered.filter(profileId => !isStartupHeld(standings, profileId));
    });
  } catch (error) {
    if (upgradeStarted) throw new RegisteredPersonUpgradeRefusedError(error);
    throw error;
  }
}

async function settleLogouts(run: StartupRun, pending: boolean): Promise<void> {
  const { workspace, lifetime, clock } = run, interrupted = takeInterruptedAccountDeletion(lifetime);
  let failure: Readonly<{ error: unknown }> | undefined;
  if (pending && (interrupted === undefined || !accountDeletionWithdrawalDecided(interrupted))) {
    try { failure = await resumeLogouts(run, interrupted); }
    catch (error) {
      if (interrupted === undefined) throw error;
      if (hasUnprovedSourceClosure(error)) refuseUnsettledAccountDeletion({ workspace, lifetime, clock, interrupted }, error);
      failure = { error };
    }
  }
  if (interrupted !== undefined) await settleInterruptedAccountDeletion({ workspace, lifetime, clock, interrupted, ...(failure && { failure }) });
}

async function prepareRegisteredPersonStores(context: StartupContext): Promise<readonly string[]> {
  const { dependencies, workspace, lifetime } = context;
  lifetime.assertHeld();
  if (!existsSync(join(workspace, ".tracker", "control", "installation.json"))) return [];
  permitAccountDeletionRecovery(lifetime);
  try {
    await resumePendingAutomaticRestore(dependencies, workspace, lifetime);
    const run = { ...context, standings: startupStandingsFor(lifetime) };
    const pendingLogouts = await prepareStartupUpgrades(run);
    await settleLogouts(run, pendingLogouts.length !== 0);
    await resumeSessions(run);
    return await upgradeSettings(run);
  } catch (error) {
    if (error instanceof RegisteredPersonUpgradeRefusedError || isAccountDeletionRefusal(error)) throw error;
    throw new AutomaticPersonRepairRefusedError(error);
  }
}

async function initializePersonStores(context: StartupContext): Promise<void> {
  const { dependencies, workspace, lifetime, clock } = context;
  const { createProfileRegistry } = dependencies;
  const registered = await prepareRegisteredPersonStores(context);
  const standings = startupStandingsFor(lifetime);
  for (const profileId of registered) {
    try { await recoverRegisteredPersonCrash(dependencies, { workspace, lifetime, profileId, clock }); }
    catch (error) {
      if (machineWideStartupFailure(error)) throw error;
      advanceStartupStanding(standings, profileId, { type: "step-failed", step: "crash-recovery", code: heldStepCode(error), cause: error });
      logHeldPerson(context, error, "profile-startup-crash-recovery");
    }
  }
  if (startupHolds(standings).length === 0) return;
  const machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  try {
    const registry = createProfileRegistry(machine), selected = registry.read().activeProfileId;
    if (selected !== null && isStartupHeld(standings, selected)) registry.advanceSession(null, "profile-startup-held");
  } finally { machine.release(); }
}

export function createStartupPersonStores(dependencies: StartupPersonStoreDependencies) {
  return Object.freeze({
    resumePendingAutomaticRestore: resumePendingAutomaticRestore.bind(undefined, dependencies),
    restoreNewestPersonBackup: restoreNewestPersonBackup.bind(undefined, dependencies),
    async upgradeRegisteredPersonStores(workspace: string, lifetime: RuntimeLifetimeLock, hostFacts: HostConfigFacts, clock: Clock = systemClock) {
      return AuthorityDatabase.stopped.withUpgradeInspections(() =>
        inspectAndUpgradeRegisteredPersonStores({ dependencies, workspace, lifetime, hostFacts, clock }));
    },
    async initializeRegisteredPersonStores(workspace: string, lifetime: RuntimeLifetimeLock, hostFacts: HostConfigFacts, clock: Clock = systemClock) {
      await AuthorityDatabase.stopped.withUpgradeInspections(() => withReusableReadonlyAuthoritySnapshots(
        () => initializePersonStores({ dependencies, workspace, lifetime, hostFacts, clock })));
    },
    async prepareApplicationDataWorkspace(sourceWorkspace: string, targetWorkspace: string, lifetime: RuntimeLifetimeLock,
      { hostFacts, clock = systemClock }: { hostFacts: HostConfigFacts; clock?: Clock }) {
      await prepareLayout({ dependencies, workspace: sourceWorkspace, lifetime, hostFacts, clock }, targetWorkspace, prepareRegisteredPersonStores);
    },
  });
}
