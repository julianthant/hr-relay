import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../../../rules/time/clock.js";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import { inspectStartupStore, StoreWitnessRefused } from "../admission/stopped-store-witness.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { reclaimStartupArtifactStages } from "../artifacts/content-addressed-artifact-writer.js";
import { takeCanonicalCredentialStartupStageRepairs } from "../configuration/canonical-credential-store.js";
import { appendLocalDebug } from "../events/local-debug-log.js";
import { hasUnprovedSourceClosure } from "../source-closure.js";
import { AuthorityDatabase } from "../sqlite/authority-database.js";
import { AuthorityFormatUnsupportedError } from "../sqlite/authority-errors.js";
import { reconcileStartupAuthorityStages } from "../sqlite/backup-service.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../sqlite/migrations.js";
import { withReusableReadonlyAuthoritySnapshots } from "../sqlite/readonly-authority-snapshot.js";
import { WindowsQueryCloseError } from "./windows-query-host.js";
import { withWindowsBackupCustody } from "./windows-backup-custody.js";
import { hasPendingShutdownBackupRetirement, resumeShutdownBackupRetirement } from "./clean-shutdown-backups.js";
import { assertMaintenanceCustodyAvailable, maintenanceCustodyAvailable, StorageMaintenanceCustodyUnavailableError } from "./custody-availability.js";
import {
  AutomaticPersonRepairRefusedError, RegisteredPersonUpgradeRefusedError, buildVersion, startupStandingsFor,
  advanceStartupStanding, isStartupHeld, machineWideStartupFailure, logHeldPerson, logRefusalReason,
  type StartupContext, type StartupRun
} from "./startup-standing.js";
import { repairBeforeStartupConversion, repairRegisteredPerson, StartupProjectionRepairError } from "./startup-store-restore.js";

function logStartupUpgradeStage(workspace: string, clock: Clock, stage: string): void {
  try {
    appendLocalDebug({ stateRoot: join(workspace, rebuildRuntimeIsolation.stateRoot), build: buildVersion(), now: clock.now(),
      event: { category: "boot", phase: "started", area: "profile-startup-upgrade", reason: stage, pinned: false } });
  } catch { return; }
}

export async function inspectAndUpgradeRegisteredPersonStores(context: StartupContext): Promise<void> {
  const { dependencies, workspace, lifetime, hostFacts, clock } = context;
  const { withStoppedMachineStorage, profileBrowserClosure } = dependencies; lifetime.assertHeld();
  if (!existsSync(join(workspace, ".tracker", "control", "installation.json"))) return;
  const standings = startupStandingsFor(lifetime), areas = { "upgrade-inspection": "profile-startup-inspection", upgrade: "profile-startup-upgrade", "upgrade-readback": "profile-startup-readback" } as const;
  const hold = (profileId: string, error: unknown, step: keyof typeof areas): void => {
    if (machineWideStartupFailure(error)) throw error;
    const refusal = new RegisteredPersonUpgradeRefusedError(error);
    if (advanceStartupStanding(standings, profileId, { type: "step-failed", step, code: refusal.code, cause: refusal })) {
      logRefusalReason(context, refusal, areas[step]);
    }
  };
  try {
    const profiles = await withStoppedMachineStorage(workspace, lifetime, async machine => {
      if (machine.machine.requiresFlatStoreMigration()) return [];
      return machine.machine.readStartupProfileIds().flatMap(profileId => {
        const pending: string[] = [];
        try {
          const inspection = AuthorityDatabase.stopped.inspectRegisteredPersonAtStartup(machine, profileId);
          if (!standings.has(profileId)) inspectStartupStore(machine, profileId, inspection);
          if (inspection.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION || inspection.requiresContinuation) pending.push(profileId);
        } catch (error) { hold(profileId, error, "upgrade-inspection"); }
        return pending;
      });
    });
    for (const profileId of profiles) {
      try {
        await withStoppedMachineStorage(workspace, lifetime, async machine => {
          const { upgradeProfileAtStartup } = await import("./upgrade.js");
          const report = await withReusableReadonlyAuthoritySnapshots(() => upgradeProfileAtStartup(
            profileBrowserClosure, machine, profileId, { hostFacts, clock, onStage: stage => logStartupUpgradeStage(workspace, clock, stage) }));
          if ((report.state !== "upgraded" && report.state !== "already-upgraded") || report.toSchemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION) throw new Error("profile-startup-upgrade-unproved");
          if (report.compaction === "failed") logStartupUpgradeStage(workspace, clock, "compaction-failed");
        });
      } catch (error) { hold(profileId, error, "upgrade"); continue; }
      try {
        await withStoppedMachineStorage(workspace, lifetime, async machine => {
          const inspection = AuthorityDatabase.stopped.inspectRegisteredPersonAtStartup(machine, profileId);
          if (inspection.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION || inspection.requiresContinuation) throw new Error("profile-startup-readback-unproved");
        });
      } catch (error) { hold(profileId, error, "upgrade-readback"); continue; }
      advanceStartupStanding(standings, profileId, { type: "upgrade-read-back" });
    }
  } catch (error) { throw new RegisteredPersonUpgradeRefusedError(error); }
}

function holdRepairFailure(context: StartupRun, profileId: string, error: unknown, repair: unknown) {
  const { standings } = context;
  if (machineWideStartupFailure(repair)) throw new AggregateError([error, repair], "startup-inspection-and-repair-failed", { cause: repair });
  const refusal = repair instanceof StoreWitnessRefused || repair instanceof AuthorityFormatUnsupportedError || repair instanceof StartupProjectionRepairError ? repair
    : new AutomaticPersonRepairRefusedError(new AggregateError([error, repair], "startup-inspection-and-repair-failed", { cause: repair }));
  advanceStartupStanding(standings, profileId, { type: "step-failed", step: "repair", code: refusal.code, cause: refusal });
  logHeldPerson(context, refusal, "profile-startup-repair");
}

function deferBackupCleanup(error: unknown) {
  if (process.platform !== "win32" || hasUnprovedSourceClosure(error)) throw error;
  process.stderr.write("[dashboard] Backup clean-up is not finished. Relay will try again.\n");
}

async function inspectProfiles(context: StartupRun) {
  const { dependencies, workspace, lifetime, clock, standings } = context;
  const { withStoppedMachineStorage } = dependencies;
  const { stateRoot, profiles } = await withStoppedMachineStorage(workspace, lifetime, async machine => ({ stateRoot: machine.stateRoot,
    profiles: machine.machine.requiresFlatStoreMigration() ? [] : machine.readProfileRegistry().profiles.filter(row => row.lifecycle === "ready").map(row => row.profileId) }),
    repairBeforeStartupConversion(context));
  let repaired = takeCanonicalCredentialStartupStageRepairs(lifetime);
  const reconcileStages = (machine: RuntimeAdmission, profileId: string) =>
    withWindowsBackupCustody(machine, profileId, async () => {
      const operation = machine.machine.maintenanceOperation();
      repaired += reclaimStartupArtifactStages(machine, profileId, operation);
      repaired += reconcileStartupAuthorityStages(machine, profileId, operation);
    }).catch((error: unknown) => {
      if (!(error instanceof WindowsQueryCloseError)) throw error;
      deferBackupCleanup(error);
    });
  for (const profileId of profiles) {
    try {
      await withStoppedMachineStorage(workspace, lifetime, async machine => {
        logStartupUpgradeStage(workspace, clock, "inspection");
        if (process.platform !== "win32" && !maintenanceCustodyAvailable() && hasPendingShutdownBackupRetirement(join(machine.stateRoot, "profiles", profileId))) {
          throw new StorageMaintenanceCustodyUnavailableError("backup-retirement");
        }
        await reconcileStages(machine, profileId);
        inspectStartupStore(machine, profileId, AuthorityDatabase.stopped.inspectRegisteredPersonAtStartup(machine, profileId, dependencies.startupBuild()));
      });
    } catch (error) {
      if (hasUnprovedSourceClosure(error) || error instanceof StorageMaintenanceCustodyUnavailableError) throw error;
      try {
        await repairRegisteredPerson(context, profileId, error);
        await withStoppedMachineStorage(workspace, lifetime, machine => reconcileStages(machine, profileId));
      }
      catch (repair) {
        holdRepairFailure(context, profileId, error, repair);
        continue;
      }
      advanceStartupStanding(standings, profileId, { type: "repaired" });
      continue;
    }
    advanceStartupStanding(standings, profileId, { type: "inspected" });
  }
  if (repaired > 0) {
    try {
      appendLocalDebug({ stateRoot, build: buildVersion(), now: clock.now(),
        event: { category: "boot", phase: "settled", area: "profile-startup-repair", reason: "unfinished-store-stages-cleared",
          message: "Cleared unfinished storage files.", pinned: false } });
    } catch (error) { void error; }
  }
  return profiles;
}

export async function prepareStartupUpgrades(context: StartupRun) {
  const { dependencies: { withStoppedMachineStorage }, workspace, lifetime, clock, standings } = context;
  const profiles = await inspectProfiles(context);
  const registered = profiles.filter(profileId => !isStartupHeld(standings, profileId));
  const pendingLogouts = await withStoppedMachineStorage(workspace, lifetime, async (machine, owned) => {
    for (const profileId of registered) {
      try {
        if (!hasPendingShutdownBackupRetirement(join(machine.stateRoot, "profiles", profileId))) continue;
        const resume = () => {
          assertMaintenanceCustodyAvailable("backup-retirement");
          const admission = machine.profiles.admitStoppedProfileRepair(profileId, machine.machine.maintenanceOperation());
          owned.push(admission);
          return resumeShutdownBackupRetirement(admission, clock);
        };
        if (process.platform === "win32") await withWindowsBackupCustody(machine, profileId, resume);
        else await resume();
      } catch (error) { deferBackupCleanup(error); }
    }
    return machine.machine.requiresFlatStoreMigration() ? [] : machine.profiles.readPendingLogoutProfileIds();
  });
  await inspectAndUpgradeRegisteredPersonStores(context);
  return pendingLogouts;
}
