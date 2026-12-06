import { randomUUID } from "node:crypto";
import { existsSync,lstatSync,readdirSync,readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { HostConfigFacts } from "../../../models/config/host-display.js";
import type { SettingsFileRecord } from "../../../models/config/settings.js";
import { ConfigSnapshotRecordSchema } from "../../../models/config/snapshot.js";
import { ERROR_CATALOG,ErrorCatalogCodeSchema,type ErrorCatalogCode } from "../../../models/failures/error-catalog.js";
import { bindErrorOrigin,causeChainToken,serializeErrorCauses,type ErrorCause } from "../../../models/failures/error-origins.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { personStartupTransition,PersonStartupStandingRefusedError,UNCHECKED_STARTUP_STANDING,type HeldStartupStanding,type PersonStartupEvent,type PersonStartupStanding } from "../../../rules/storage/person-startup-standing.js";
import { systemClock,type Clock } from "../../../rules/time/clock.js";
import { resolveConfigWithProvenance } from "../../app/config/resolve.js";
import { rebuildRuntimeIsolation,runtimeProfile } from "../../app/config/runtime-isolation.js";
import { acquireRecoveryRuntimeRestore,type RuntimeAdmission,type StartupRegistrationProof } from "../admission/admission.js";
import { acquireEntrypointAdmission } from "../admission/bootstrap-admission.js";
import { readAuthorityRestoreJournal,recoverFixedLayoutPublication,withDefaultLayoutSource,type FixedLayoutPublication } from "../admission/installation.js";
import type { OfflineMaintenanceOperation,RuntimeLifetimeLock } from "../admission/lifetime-lock.js";
import { reclaimStartupArtifactStages } from "../artifacts/content-addressed-artifact-writer.js";
import { takeCanonicalCredentialStartupStageRepairs } from "../configuration/canonical-credential-store.js";
import { createCredentialStore } from "../configuration/credential-store.js";
import { appendLocalDebug } from "../events/local-debug-log.js";
import { hasUnprovedSourceClosure,retainAuthoritySourceClosure } from "../source-closure.js";
import { AuthorityDatabase } from "../sqlite/authority-database.js";
import { AuthorityFormatUnsupportedError } from "../sqlite/authority-errors.js";
import type { AuthorityRepositories } from "../sqlite/authority-repositories.js";
import { reconcileStartupAuthorityStages } from "../sqlite/backup-service.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../sqlite/migrations.js";
import { OfflineAuthorityRestoreService,resumeAutomaticAuthorityRestore } from "../sqlite/offline-restore.js";
import { withReusableReadonlyAuthoritySnapshots } from "../sqlite/readonly-authority-snapshot.js";
import { hasPendingShutdownBackupRetirement,resumeShutdownBackupRetirement } from "./clean-shutdown-backups.js";
import { assertMaintenanceCustodyAvailable,maintenanceCustodyAvailable,StorageMaintenanceCustodyUnavailableError } from "./custody-availability.js";
import { file as layoutFile,hash as layoutHash } from "./existing-data-backup-files.js";
import { activateFixedLayoutProfiles,assertFixedLayoutSourceFence,createFixedLayoutDirectory,fixedLayoutEntries,FixedLayoutIntentSchema,FixedLayoutRefusedError,fixedLayoutOutputPaths,fixedLayoutUnfinished,readFixedLayoutIntent,type FixedLayoutActivation } from "./fixed-layout.js";
import { prepareStoppedBackupClosure,probeRestoreProfileBrowsersClosed,ProfileRestoreBrowserCustodyUnprovedError,type ProfileBrowserClosure,type StoppedBackupClosure } from "./profile-inventory.js";
import type { upgradeProtectedSettings } from "./protected-settings-upgrade.js";

export class RegisteredPersonUpgradeRefusedError extends Error {
  readonly code: "STORAGE_PROFILE_UPGRADE_REFUSED" | "STORAGE_PROFILE_UPGRADE_UNRESOLVED_WRITES";
  constructor(cause: unknown) {
    const code = causedByUnresolvedWrites(cause) ? "STORAGE_PROFILE_UPGRADE_UNRESOLVED_WRITES" : "STORAGE_PROFILE_UPGRADE_REFUSED";
    super(ERROR_CATALOG[code].text, { cause });
    this.code = code;
    this.name = "RegisteredPersonUpgradeRefusedError";
  }
}

function causedByUnresolvedWrites(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause.message === "authority-upgrade-unresolved-writes") return true;
  }
  return false;
}

export const buildVersion = () => z.object({ version: z.string() }).parse(JSON.parse(readFileSync(new URL("../../../../package.json", import.meta.url), "utf8"))).version;

/** Unproved closure and unavailable maintenance or browser custody are machine conditions, never one person's hold. */
function machineWideStartupFailure(error: unknown, seen = new Set<unknown>()): boolean {
  if (seen.has(error)) return false;
  seen.add(error);
  if (hasUnprovedSourceClosure(error) || error instanceof StorageMaintenanceCustodyUnavailableError || error instanceof ProfileRestoreBrowserCustodyUnprovedError) return true;
  if (!(error instanceof Error)) return false;
  return machineWideStartupFailure(error.cause, seen) || error instanceof AggregateError && (error.errors as readonly unknown[]).some(nested => machineWideStartupFailure(nested, seen));
}

/** The sign-in code of a hold whose step error may carry no catalog code; such a hold is refused as a conversion (F2). */
function heldStepCode(error: unknown): ErrorCatalogCode {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  const parsed = ErrorCatalogCodeSchema.safeParse(code);
  return parsed.success ? parsed.data : "PROFILE_STARTUP_CONVERSION_REFUSED";
}

/** Each person's startup standing for one runtime lifetime; boot continues for everyone who is not held. */
const startupStandings = new WeakMap<object, Map<string, PersonStartupStanding>>();
function startupStandingsFor(lifetime: object): Map<string, PersonStartupStanding> {
  const standings = startupStandings.get(lifetime) ?? new Map<string, PersonStartupStanding>();
  startupStandings.set(lifetime, standings);
  return standings;
}

/** Applies one startup event and reports whether it wrote a new hold, so each hold is logged once. */
function advanceStartupStanding(standings: Map<string, PersonStartupStanding>, profileId: string, event: PersonStartupEvent): boolean {
  const before = standings.get(profileId) ?? UNCHECKED_STARTUP_STANDING;
  const next = personStartupTransition(before, event);
  if ("refused" in next) throw new PersonStartupStandingRefusedError(next.refused, before.standing, event.type);
  if (next.state === before) return false;
  // A person who becomes held goes last, so the layout move refuses with the earliest hold still standing.
  if (next.state.standing === "held" && before.standing !== "held") standings.delete(profileId);
  standings.set(profileId, next.state);
  return next.state.standing === "held";
}

function isStartupHeld(standings: ReadonlyMap<string, PersonStartupStanding> | undefined, profileId: string): boolean {
  return standings?.get(profileId)?.standing === "held";
}

export function isStartupProfileHeld(lifetime: RuntimeLifetimeLock, profileId: string): boolean {
  return startupStandingForProfile(lifetime, profileId)?.standing === "held";
}

function startupHolds(standings: ReadonlyMap<string, PersonStartupStanding>): HeldStartupStanding[] {
  return [...standings.values()].filter((standing): standing is HeldStartupStanding => standing.standing === "held");
}

export function startupStandingForProfile(lifetime: object, profileId: string): PersonStartupStanding | undefined {
  return startupStandings.get(lifetime)?.get(profileId);
}

export class StartupProjectionRepairError extends Error {
  readonly code = "STORAGE_PROFILE_PROJECTION_REPAIR_FAILED";
  constructor(cause: unknown) { super(ERROR_CATALOG.STORAGE_PROFILE_PROJECTION_REPAIR_FAILED.text, { cause }); this.name = "StartupProjectionRepairError"; }
}

export class AutomaticPersonRepairRefusedError extends Error {
  readonly code = "STORAGE_AUTOMATIC_REPAIR_REFUSED";
  constructor(cause: unknown) { super(ERROR_CATALOG.STORAGE_AUTOMATIC_REPAIR_REFUSED.text, { cause }); this.name = "AutomaticPersonRepairRefusedError"; }
}

export class RuntimeCustodyUncertainError extends AggregateError {
  readonly code = "RUNTIME_CUSTODY_UNCERTAIN";
  constructor(causes: readonly unknown[]) {
    super(causes, ERROR_CATALOG.RUNTIME_CUSTODY_UNCERTAIN.text, { cause: causes[0] });
    this.name = "RuntimeCustodyUncertainError";
  }
}
bindErrorOrigin(RuntimeCustodyUncertainError, "runtime-custody-uncertain");

interface StartupPersonStoreDependencies {
  readonly withStoppedMachineStorage: <Result>(workspace: string, lifetime: RuntimeLifetimeLock,
    work: (machine: RuntimeAdmission, owned: RuntimeAdmission[]) => Promise<Result>) => Promise<Result>;
  readonly profileBrowserClosure: ProfileBrowserClosure;
  readonly appendEmergencyFault: (input: { stateRoot: string; build: string; code: string; now: Date; area: string; reason: string;
    cause?: Pick<ErrorCause, "name" | "stack"> }) => unknown;
  readonly rebuildStagedProjections: (stateRoot: string, appVersion: string, clock: Clock, admission: RuntimeAdmission) =>
    (stagedPath: string, restoreAdmission: OfflineMaintenanceOperation) => Promise<void>;
  readonly openStoppedStartupRecovery: (machine: RuntimeAdmission, admission: RuntimeAdmission, clock: Clock) => AuthorityDatabase;
  readonly reconcileStoppedStartupCrash: (input: { machine: RuntimeAdmission; admission: RuntimeAdmission; database: AuthorityDatabase;
    clock: Clock; lock: RuntimeLifetimeLock }) => void;
  readonly StartupCrashRecoveryRefusedError: new (cause: unknown) => Error;
  readonly composeProfileRuntime: (input: { admission: RuntimeAdmission; hostFacts: HostConfigFacts; clock: Clock }) => {
    readonly storage: {
      readonly session: {
        logoutOperations(): readonly { readonly operationId: string; readonly profileId: string; readonly phase: string }[];
        resumeLogout(operationId: string): unknown;
      };
    };
    readonly logout: {
      awaitClosurePreparation(profileId: string): Promise<void>;
      close(): Promise<void>;
    };
  };
  readonly createProfileSession: (input: { machineRoot: string; admission: RuntimeAdmission; clock: Clock }) => {
    recoverOnboarding(options: { deferActivation: boolean; finishOnly: boolean; registrationProofs: readonly StartupRegistrationProof[] }): Promise<void>;
    closeOnboarding(): Promise<void>;
    close(): void;
    reconcileDuoReenrolCommits(): readonly { readonly profileId: string; readonly error: Error & { readonly code: ErrorCatalogCode } }[];
  };
  readonly createProfileRegistry: (admission: RuntimeAdmission) => {
    read(): { readonly activeProfileId: string | null };
    advanceSession(profileId: null, reason: "profile-startup-held"): unknown;
  };
  readonly readableWorkflowDescriptors: () => NonNullable<Parameters<typeof upgradeProtectedSettings>[5]>;
  readonly upgradeStoppedControl: (control: RuntimeAdmission, hostFacts: HostConfigFacts, clock: Clock) => Promise<void>;
  readonly openFixedLayoutSource: (machine: RuntimeAdmission, admission: RuntimeAdmission, clock: Clock) => AuthorityDatabase;
  readonly readBootSettings: (repositories: AuthorityRepositories) => SettingsFileRecord;
}

/** Error text can carry input, so the boot log gets a leading kebab-case token plus closed cause rows (class, code, SQLite result code, frames). */
function logRefusalReason(dependencies: StartupPersonStoreDependencies, stateRoot: string, refusal: Error & { code: string }, area: string, clock: Clock): void {
  const { appendEmergencyFault } = dependencies;
  const reason = causeChainToken(refusal.cause) ?? "unnamed-cause";
  // The refusal is already held for the person; a boot log that cannot be written must not turn it into a boot failure.
  try {
    const build = buildVersion(), now = clock.now();
    appendEmergencyFault({ stateRoot, build, code: refusal.code, now, area, reason });
    for (const cause of serializeErrorCauses(refusal.cause)) {
      appendEmergencyFault({ stateRoot, build, code: cause.code, cause, now, area, reason: cause.reason });
    }
  } catch { /* best effort */ }
}

function hasStringCode(refusal: Error): refusal is Error & { code: string } {
  return "code" in refusal && typeof refusal.code === "string";
}

function codedHeldRefusal(refusal: unknown): (Error & { code: string }) | undefined {
  if (!(refusal instanceof Error)) return undefined;
  return hasStringCode(refusal) ? refusal : new RegisteredPersonUpgradeRefusedError(refusal);
}

function logHeldPerson(dependencies: StartupPersonStoreDependencies, workspace: string, refusal: unknown, area: string, clock: Clock): void {
  const coded = codedHeldRefusal(refusal);
  if (coded === undefined) return;
  logRefusalReason(dependencies, join(workspace, rebuildRuntimeIsolation.stateRoot), coded, area, clock);
}

async function resumePendingAutomaticRestore(dependencies: StartupPersonStoreDependencies, workspace: string, lifetime: RuntimeLifetimeLock): Promise<void> {
  const { profileBrowserClosure } = dependencies;
  lifetime.assertExclusiveWorkspaceTarget(workspace);
  const path = join(workspace, ".tracker", "control", "journal.json");
  if (existsSync(path)) assertMaintenanceCustodyAvailable("restore");
  const pending = readAuthorityRestoreJournal(workspace);
  if (pending === undefined) return;
  const operation = lifetime.beginOfflineMaintenance(workspace);
  let admission: RuntimeAdmission | undefined;
  try {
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

async function repairRegisteredPerson(dependencies: StartupPersonStoreDependencies, workspace: string, lifetime: RuntimeLifetimeLock, profileId: string, clock: Clock, inspection: unknown): Promise<void> {
  const { withStoppedMachineStorage } = dependencies;
  lifetime.assertHeld();
  assertMaintenanceCustodyAvailable("restore");
  const classification = await withStoppedMachineStorage(workspace, lifetime, async machine => AuthorityDatabase.classifyStartupFailure(machine, profileId));
  if (classification.kind === "version-skew") throw classification.error;
  if (classification.kind === "intact") throw inspection;
  if (classification.kind === "missing-run-search-projection") {
    try {
      await withStoppedMachineStorage(workspace, lifetime, async (machine, owned) => {
        const operation = machine.machine.maintenanceOperation(), admission = machine.profiles.admitStoppedProfileRepair(profileId, operation);
        owned.push(admission);
        AuthorityDatabase.repairMissingRunSearchProjection(admission, operation, clock);
      });
      await withStoppedMachineStorage(workspace, lifetime, async machine => { AuthorityDatabase.inspectRegisteredPersonAtStartup(machine, profileId); });
    } catch (error) {
      if (hasUnprovedSourceClosure(error)) throw error;
      throw new StartupProjectionRepairError(error);
    }
    return;
  }
  await withStoppedMachineStorage(workspace, lifetime, async (machine, owned) => {
    const operation = machine.machine.maintenanceOperation(), admission = machine.profiles.admitStoppedProfileRepair(profileId, operation);
    owned.push(admission);
    await restoreNewestPersonBackup(dependencies, admission, operation, clock);
  });
}

async function restoreNewestPersonBackup(dependencies: StartupPersonStoreDependencies, admission: RuntimeAdmission, operation: OfflineMaintenanceOperation, clock: Clock) {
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

async function recoverRegisteredPersonCrash(dependencies: StartupPersonStoreDependencies, workspace: string, lifetime: RuntimeLifetimeLock, profileId: string, clock: Clock): Promise<void> {
  const { withStoppedMachineStorage, profileBrowserClosure, openStoppedStartupRecovery, reconcileStoppedStartupCrash, StartupCrashRecoveryRefusedError } = dependencies;
  await withStoppedMachineStorage(workspace, lifetime, async (machine, owned) => {
    const admission = machine.profiles.admitStoppedProfileRepair(profileId, machine.machine.maintenanceOperation()); owned.push(admission);
    let database: AuthorityDatabase | undefined, primary: { error: unknown } | undefined;
    try {
      await probeRestoreProfileBrowsersClosed(admission, join(workspace, rebuildRuntimeIsolation.processLockRoot), machine.machine.maintenanceOperation(), clock, profileBrowserClosure);
      database = openStoppedStartupRecovery(machine, admission, clock);
      reconcileStoppedStartupCrash({ machine, admission, database, clock, lock: lifetime });
    } catch (error) { primary = { error }; }
    if (primary !== undefined && hasUnprovedSourceClosure(primary.error)) throw retainAuthoritySourceClosure([primary.error], { admission, ...(database === undefined ? {} : { database }) });
    try { database?.close(); } catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { admission, ...(database === undefined ? {} : { database }) }); }
    if (primary !== undefined) throw primary.error instanceof StartupCrashRecoveryRefusedError ? primary.error : new StartupCrashRecoveryRefusedError(primary.error);
  });
}

async function upgradeRegisteredPersonStores(dependencies: StartupPersonStoreDependencies, workspace: string, lifetime: RuntimeLifetimeLock,
  hostFacts: HostConfigFacts, clock: Clock = systemClock): Promise<void> {
  return AuthorityDatabase.withUpgradeInspections(() => inspectAndUpgradeRegisteredPersonStores(dependencies, workspace, lifetime, hostFacts, clock));
}

function logStartupUpgradeStage(workspace: string, clock: Clock, stage: string): void {
  // A full or unavailable diagnostic log must not interrupt stopped maintenance.
  try {
    appendLocalDebug({ stateRoot: join(workspace, rebuildRuntimeIsolation.stateRoot), build: buildVersion(), now: clock.now(),
      event: { category: "boot", phase: "started", area: "profile-startup-upgrade", reason: stage, pinned: false } });
  } catch { /* best effort */ }
}

async function inspectAndUpgradeRegisteredPersonStores(dependencies: StartupPersonStoreDependencies, workspace: string, lifetime: RuntimeLifetimeLock, hostFacts: HostConfigFacts, clock: Clock): Promise<void> {
  const { withStoppedMachineStorage, profileBrowserClosure } = dependencies;
  lifetime.assertHeld();
  if (!existsSync(join(workspace, ".tracker", "control", "installation.json"))) return;
  const standings = startupStandingsFor(lifetime);
  const areas = { "upgrade-inspection": "profile-startup-inspection", upgrade: "profile-startup-upgrade", "upgrade-readback": "profile-startup-readback" } as const;
  const hold = (profileId: string, error: unknown, step: keyof typeof areas): void => {
    if (machineWideStartupFailure(error)) throw error;
    const refusal = new RegisteredPersonUpgradeRefusedError(error);
    if (advanceStartupStanding(standings, profileId, { type: "step-failed", step, code: refusal.code, cause: refusal })) {
      logRefusalReason(dependencies, join(workspace, rebuildRuntimeIsolation.stateRoot), refusal, areas[step], clock);
    }
  };
  try {
    const profiles = await withStoppedMachineStorage(workspace, lifetime, async machine => {
      if (machine.machine.requiresFlatStoreMigration()) return [];
      return machine.machine.readStartupProfileIds().flatMap(profileId => {
        let inspection: ReturnType<typeof AuthorityDatabase.inspectRegisteredPersonAtStartup> | undefined;
        try { inspection = AuthorityDatabase.inspectRegisteredPersonAtStartup(machine, profileId); }
        catch (error) { hold(profileId, error, "upgrade-inspection"); }
        if (inspection === undefined) return [];
        return inspection.schemaVersion === CURRENT_AUTHORITY_SCHEMA_VERSION && !inspection.requiresContinuation ? [] : [profileId];
      });
    });
    for (const profileId of profiles) {
      try {
        await withStoppedMachineStorage(workspace, lifetime, async machine => {
          const { upgradeProfileAtStartup } = await import("./upgrade.js");
          const report = await withReusableReadonlyAuthoritySnapshots(() => upgradeProfileAtStartup(
            profileBrowserClosure, machine, profileId, hostFacts, clock, stage => logStartupUpgradeStage(workspace, clock, stage)));
          if ((report.state !== "upgraded" && report.state !== "already-upgraded") || report.toSchemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION) throw new Error("profile-startup-upgrade-unproved");
          if (report.compaction === "failed") logStartupUpgradeStage(workspace, clock, "compaction-failed");
        });
      } catch (error) { hold(profileId, error, "upgrade"); continue; }
      try {
        await withStoppedMachineStorage(workspace, lifetime, async machine => {
          const inspection = AuthorityDatabase.inspectRegisteredPersonAtStartup(machine, profileId);
          if (inspection.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION || inspection.requiresContinuation) throw new Error("profile-startup-readback-unproved");
        });
      } catch (error) { hold(profileId, error, "upgrade-readback"); continue; }
      advanceStartupStanding(standings, profileId, { type: "upgrade-read-back" });
    }
  } catch (error) { throw new RegisteredPersonUpgradeRefusedError(error); }
}

async function prepareStartupUpgrades(dependencies: StartupPersonStoreDependencies, workspace: string, lifetime: RuntimeLifetimeLock, hostFacts: HostConfigFacts,
  clock: Clock, standings: Map<string, PersonStartupStanding>) {
  const { withStoppedMachineStorage } = dependencies;
  const { stateRoot, profiles } = await withStoppedMachineStorage(workspace, lifetime, async machine => ({ stateRoot: machine.stateRoot,
    profiles: machine.machine.requiresFlatStoreMigration() ? [] : machine.readProfileRegistry().profiles.filter(row => row.lifecycle === "ready").map(row => row.profileId) }));
  let repaired = takeCanonicalCredentialStartupStageRepairs(lifetime);
  const reconcileStages = (machine: RuntimeAdmission, profileId: string) => {
    const operation = machine.machine.maintenanceOperation();
    repaired += reclaimStartupArtifactStages(machine, profileId, operation);
    repaired += reconcileStartupAuthorityStages(machine, profileId, operation);
  };
  for (const profileId of profiles) {
    try {
      await withStoppedMachineStorage(workspace, lifetime, async machine => {
        logStartupUpgradeStage(workspace, clock, "inspection");
        if (!maintenanceCustodyAvailable() && hasPendingShutdownBackupRetirement(join(machine.stateRoot, "profiles", profileId))) {
          throw new StorageMaintenanceCustodyUnavailableError("backup-retirement");
        }
        reconcileStages(machine, profileId);
        AuthorityDatabase.inspectRegisteredPersonAtStartup(machine, profileId);
      });
    } catch (error) {
      if (hasUnprovedSourceClosure(error) || error instanceof StorageMaintenanceCustodyUnavailableError) throw error;
      try {
        await repairRegisteredPerson(dependencies, workspace, lifetime, profileId, clock, error);
        await withStoppedMachineStorage(workspace, lifetime, async machine => { reconcileStages(machine, profileId); });
      }
      catch (repair) {
        if (machineWideStartupFailure(repair)) throw new AggregateError([error, repair], "startup-inspection-and-repair-failed", { cause: repair });
        const refusal = repair instanceof AuthorityFormatUnsupportedError || repair instanceof StartupProjectionRepairError ? repair
          : new AutomaticPersonRepairRefusedError(new AggregateError([error, repair], "startup-inspection-and-repair-failed", { cause: repair }));
        advanceStartupStanding(standings, profileId, { type: "step-failed", step: "repair", code: refusal.code, cause: refusal });
        logHeldPerson(dependencies, workspace, refusal, "profile-startup-repair", clock);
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
    } catch { /* The debug log does not gate startup. */ }
  }
  const registered = profiles.filter(profileId => !isStartupHeld(standings, profileId));
  const pendingLogouts = await withStoppedMachineStorage(workspace, lifetime, async (machine, owned) => {
    for (const profileId of registered) if (hasPendingShutdownBackupRetirement(join(machine.stateRoot, "profiles", profileId))) {
      assertMaintenanceCustodyAvailable("backup-retirement");
      const admission = machine.profiles.admitStoppedProfileRepair(profileId, machine.machine.maintenanceOperation()); owned.push(admission);
      await resumeShutdownBackupRetirement(admission, clock);
    }
    return machine.machine.requiresFlatStoreMigration() ? [] : machine.profiles.readPendingLogoutProfileIds();
  });
  await inspectAndUpgradeRegisteredPersonStores(dependencies, workspace, lifetime, hostFacts, clock);
  return pendingLogouts;
}

async function prepareRegisteredPersonStores(dependencies: StartupPersonStoreDependencies, workspace: string, lifetime: RuntimeLifetimeLock,
  hostFacts: HostConfigFacts, clock: Clock): Promise<readonly string[]> {
  const { withStoppedMachineStorage, composeProfileRuntime, createProfileSession, profileBrowserClosure, readableWorkflowDescriptors } = dependencies;
  lifetime.assertHeld();
  if (!existsSync(join(workspace, ".tracker", "control", "installation.json"))) return [];
  try {
    await resumePendingAutomaticRestore(dependencies, workspace, lifetime);
    const standings = startupStandingsFor(lifetime);
    const pendingLogouts = await prepareStartupUpgrades(dependencies, workspace, lifetime, hostFacts, clock, standings);
    if (pendingLogouts.length !== 0) {
      const logoutMachine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
      let logoutRuntime: ReturnType<typeof composeProfileRuntime> | undefined;
      let logoutFailure: { error: unknown } | undefined;
      try {
        logoutRuntime = composeProfileRuntime({ admission: logoutMachine, hostFacts, clock });
        for (const operation of logoutRuntime.storage.session.logoutOperations()) {
          if (operation.phase === "complete" || isStartupHeld(standings, operation.profileId)) continue;
          logoutRuntime.storage.session.resumeLogout(operation.operationId);
          await logoutRuntime.logout.awaitClosurePreparation(operation.profileId);
          logoutRuntime.storage.session.resumeLogout(operation.operationId);
        }
      } catch (error) { logoutFailure = { error }; }
      if (logoutFailure !== undefined && hasUnprovedSourceClosure(logoutFailure.error)) throw retainAuthoritySourceClosure([logoutFailure.error], { admission: { logoutMachine, logoutRuntime } });
      try { await logoutRuntime?.logout.close(); logoutMachine.release(); }
      catch (error) { throw retainAuthoritySourceClosure(logoutFailure === undefined ? [error] : [logoutFailure.error, error], { admission: { logoutMachine, logoutRuntime } }); }
      if (logoutFailure !== undefined) throw logoutFailure.error;
    }
    const { registrationProofs, readyReenrolCommits } = await withStoppedMachineStorage(workspace, lifetime, async machine => {
      if (machine.machine.requiresFlatStoreMigration()) return { registrationProofs: undefined, readyReenrolCommits: [] };
      const registrationProofs = await machine.profiles.captureStartupRegistrationProofs();
      // Onboarding may change the operations directory. In that case read it after recovery.
      const readyReenrolCommits = registrationProofs.length === 0 ? machine.profiles.readDuoReenrolCommitProfileIds() : undefined;
      return { registrationProofs, readyReenrolCommits };
    });
    if (registrationProofs !== undefined && registrationProofs.length !== 0) {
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
    const reenrolCommits = readyReenrolCommits ?? await withStoppedMachineStorage(workspace, lifetime, async machine => machine.machine.requiresFlatStoreMigration() ? [] : machine.profiles.readDuoReenrolCommitProfileIds());
    if (reenrolCommits.length !== 0) {
      const commitMachine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
      let commits: ReturnType<typeof createProfileSession> | undefined;
      let commitFailure: { error: unknown } | undefined;
      try {
        commits = createProfileSession({ machineRoot: commitMachine.stateRoot, admission: commitMachine, clock });
        for (const unproved of commits.reconcileDuoReenrolCommits()) {
          advanceStartupStanding(standings, unproved.profileId, { type: "step-failed", step: "duo-reenrol", code: unproved.error.code, cause: unproved.error });
          logHeldPerson(dependencies, workspace, unproved.error, "profile-startup-duo-reenrol", clock);
        }
      } catch (error) { commitFailure = { error }; }
      if (commitFailure !== undefined && hasUnprovedSourceClosure(commitFailure.error)) throw retainAuthoritySourceClosure([commitFailure.error], { admission: { commitMachine, commits } });
      try { commits?.close(); commitMachine.release(); }
      catch (error) { throw retainAuthoritySourceClosure(commitFailure === undefined ? [error] : [commitFailure.error, error], { admission: { commitMachine, commits } }); }
      if (commitFailure !== undefined) throw commitFailure.error;
    }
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
              admission, profileBrowserClosure, operation, clock, processLockRoot, readableWorkflowDescriptors()));
          } catch (error) {
            if (hasUnprovedSourceClosure(error)) throw error;
            advanceStartupStanding(standings, profileId, { type: "step-failed", step: "settings-upgrade", code: heldStepCode(error), cause: error });
            logHeldPerson(dependencies, workspace, error, "profile-startup-settings-upgrade", clock);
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
  } catch (error) {
    if (error instanceof RegisteredPersonUpgradeRefusedError) throw error;
    throw new AutomaticPersonRepairRefusedError(error);
  }
}

async function initializeRegisteredPersonStores(dependencies: StartupPersonStoreDependencies, workspace: string, lifetime: RuntimeLifetimeLock,
  hostFacts: HostConfigFacts, clock: Clock = systemClock): Promise<void> {
  await AuthorityDatabase.withUpgradeInspections(() => withReusableReadonlyAuthoritySnapshots(
    () => initializePersonStores(dependencies, workspace, lifetime, hostFacts, clock)));
}

async function initializePersonStores(dependencies: StartupPersonStoreDependencies, workspace: string, lifetime: RuntimeLifetimeLock,
  hostFacts: HostConfigFacts, clock: Clock): Promise<void> {
  const { createProfileRegistry } = dependencies;
  const registered = await prepareRegisteredPersonStores(dependencies, workspace, lifetime, hostFacts, clock);
  const standings = startupStandingsFor(lifetime);
  for (const profileId of registered) {
    try { await recoverRegisteredPersonCrash(dependencies, workspace, lifetime, profileId, clock); }
    catch (error) {
      if (machineWideStartupFailure(error)) throw error;
      advanceStartupStanding(standings, profileId, { type: "step-failed", step: "crash-recovery", code: heldStepCode(error), cause: error });
      logHeldPerson(dependencies, workspace, error, "profile-startup-crash-recovery", clock);
    }
  }
  if (startupHolds(standings).length === 0) return;
  // No session exists at boot; a held person left selected would block every other sign-in and could not log out.
  const machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  try {
    const registry = createProfileRegistry(machine), selected = registry.read().activeProfileId;
    if (selected !== null && isStartupHeld(standings, selected)) registry.advanceSession(null, "profile-startup-held");
  } finally { machine.release(); }
}

async function prepareApplicationDataWorkspace(dependencies: StartupPersonStoreDependencies, sourceWorkspace: string, targetWorkspace: string, lifetime: RuntimeLifetimeLock,
  hostFacts: HostConfigFacts, clock: Clock = systemClock): Promise<void> {
  const { withStoppedMachineStorage, profileBrowserClosure, upgradeStoppedControl, openFixedLayoutSource, readBootSettings } = dependencies;
  if (sourceWorkspace === targetWorkspace) throw new Error("fixed-layout-source-target-equal");
  lifetime.assertHeld();
  const journal = readFixedLayoutIntent(targetWorkspace);
  const isolated = runtimeProfile !== "production";
  if (isolated && journal !== undefined) throw new Error("runtime-profile-foreign-layout-journal");
  const unfinished = fixedLayoutUnfinished(journal?.phase ?? "absent");
  if (unfinished && journal?.sourceWorkspace !== sourceWorkspace) throw new Error("fixed-layout-recovery-source-foreign");
  let publication: FixedLayoutPublication | undefined;
  if (unfinished) {
    assertMaintenanceCustodyAvailable("layout-migration");
    publication = recoverFixedLayoutPublication(targetWorkspace, lifetime);
  }
  else {
    const targetControl = lstatSync(join(targetWorkspace, ".tracker", "control"), { throwIfNoEntry: false });
    const sourceControl = isolated ? undefined : lstatSync(join(sourceWorkspace, ".tracker", "control"), { throwIfNoEntry: false });
    const sourceData = isolated ? undefined : lstatSync(join(sourceWorkspace, rebuildRuntimeIsolation.stateRoot), { throwIfNoEntry: false });
    if (journal?.phase === "complete" || targetControl !== undefined) {
      if (targetControl === undefined || !existsSync(join(targetWorkspace, ".tracker", "control", "installation.json"))
        || !existsSync(join(targetWorkspace, ".tracker", "control", "locator.json"))
        || !existsSync(join(targetWorkspace, rebuildRuntimeIsolation.stateRoot))) throw new Error("fixed-layout-target-established-missing");
      if (sourceControl !== undefined || (sourceData !== undefined && journal?.sourceWorkspace !== sourceWorkspace)) throw new Error("fixed-layout-two-installations-present");
      if (sourceData !== undefined && journal !== undefined) assertFixedLayoutSourceFence(journal);
      return;
    }
    if (lstatSync(join(targetWorkspace, rebuildRuntimeIsolation.stateRoot), { throwIfNoEntry: false }) !== undefined) throw new Error("fixed-layout-target-established-missing-control");
    if (sourceControl === undefined) {
      if (sourceData !== undefined) throw new Error("fixed-layout-source-established-missing-control");
      const tracker = join(targetWorkspace, ".tracker");
      if (lstatSync(tracker, { throwIfNoEntry: false }) !== undefined && readdirSync(tracker).length !== 0) throw new Error("fixed-layout-target-membership-unknown");
      createFixedLayoutDirectory(targetWorkspace); return;
    }
    assertMaintenanceCustodyAvailable("layout-migration");
    publication = await withDefaultLayoutSource(sourceWorkspace, lifetime, async () => {
      await resumePendingAutomaticRestore(dependencies, sourceWorkspace, lifetime);
      await withStoppedMachineStorage(sourceWorkspace, lifetime, async convert => {
        if (convert.machine.requiresFlatStoreMigration()) await convert.startCleanFlatStore(profileBrowserClosure);
      });
      await withStoppedMachineStorage(sourceWorkspace, lifetime, control => upgradeStoppedControl(control, hostFacts, clock));
      await prepareRegisteredPersonStores(dependencies, sourceWorkspace, lifetime, hostFacts, clock);
      // The layout moves every person at the current schema, so one held person stops the move with their own refusal.
      const [held] = startupHolds(startupStandingsFor(lifetime));
      if (held !== undefined) throw held.cause instanceof Error ? held.cause : new FixedLayoutRefusedError(held.cause);
      return withStoppedMachineStorage(sourceWorkspace, lifetime, async (machine, owned) => {
        const sources: Array<{ admission: RuntimeAdmission; closure: StoppedBackupClosure }> = [], profiles: FixedLayoutActivation[] = [];
        const operation = machine.machine.maintenanceOperation();
        for (const profileId of machine.machine.readStartupProfileIds()) {
          const admission = await machine.upgrade.forStoppedProfileLayout(profileBrowserClosure, profileId, operation, clock, hostFacts);
          owned.push(admission);
          const processLockRoot = join(sourceWorkspace, rebuildRuntimeIsolation.processLockRoot);
          const closure = await prepareStoppedBackupClosure(profileBrowserClosure, admission, operation, clock, processLockRoot);
          sources.push({ admission, closure });
          const { backupStoppedAuthority } = await import("./upgrade.js");
          const backup = await backupStoppedAuthority(closure, admission, admission.stateRoot, clock, processLockRoot, operation, "schema-migration");
          const manifest = backup.manifests[0];
          if (backup.manifests.length !== 1 || manifest === undefined || manifest.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION) throw new Error("fixed-layout-current-backup-required");
          const database = openFixedLayoutSource(machine, admission, clock);
          let primary: { error: unknown } | undefined;
          try {
            const saved = readBootSettings(database.authority), priorActive = database.authority.runtimeConfig.get();
            const targetRoot = join(targetWorkspace, rebuildRuntimeIsolation.stateRoot, "profiles", profileId);
            const previousBrowserRoot = saved.settings.paths?.browserProfileRoot;
            if (previousBrowserRoot !== undefined && previousBrowserRoot !== join(admission.stateRoot, "browsers")) throw new Error("fixed-layout-custom-browser-root-unsupported");
            const priorSnapshot = priorActive === undefined ? undefined : database.authority.configSnapshots.get(priorActive.configSnapshotId);
            if (priorActive !== undefined && (priorSnapshot === undefined || priorSnapshot.fingerprint !== priorActive.configFingerprint)) throw new Error("fixed-layout-active-snapshot-required");
            const outputPaths = priorSnapshot === undefined ? {} : fixedLayoutOutputPaths(saved.settings, priorSnapshot.config.paths, admission.stateRoot, targetRoot);
            const settingsUpdate = previousBrowserRoot === undefined && Object.keys(outputPaths).length === 0 ? undefined
              : { commandId: randomUUID(), auditId: randomUUID(), ...(previousBrowserRoot === undefined ? {} : { previousBrowserRoot }), outputPaths };
            const settings = settingsUpdate === undefined ? saved.settings : { ...saved.settings, paths: { ...saved.settings.paths, ...outputPaths,
              ...(previousBrowserRoot === undefined ? {} : { browserProfileRoot: join(targetRoot, "browsers") }) } };
            const resolved = resolveConfigWithProvenance(settings, hostFacts, clock, { stateRoot: targetRoot, artifactRoot: join(targetRoot, "artifacts") });
            const snapshot = ConfigSnapshotRecordSchema.parse({ configSnapshotId: randomUUID(), revision: saved.revision + (settingsUpdate === undefined ? 0 : 1),
              config: resolved.config, preferences: resolved.preferences, preferencesFingerprint: resolved.preferencesFingerprint, provenance: resolved.provenance, fingerprint: resolved.fingerprint, capturedAt: clock.now().toISOString(), capturedBy: LOCAL_OPERATOR_ACTOR_ID });
            profiles.push({ profileId, sourceRoot: admission.stateRoot, authorityPath: join(targetRoot, "state.db"), backupFileName: manifest.backupFileName,
              backupSha256: manifest.sha256, backupManifestSha256: layoutHash(layoutFile(join(admission.stateRoot, "backups", "authority", `${manifest.backupFileName}.manifest.json`), "managed data").bytes),
              preAuthorityGeneration: manifest.authorityGeneration, preAuthorityContentFingerprint: manifest.authorityContentFingerprint,
              settingsRevision: saved.revision, settingsFingerprint: saved.settingsFingerprint, priorActive: priorActive ?? null,
              ...(priorActive === undefined ? { settingsInitialization: { commandId: randomUUID(), auditId: randomUUID() } } : {}),
              ...(admission.upgrade.stoppedUpgradeLogout() === undefined ? {} : { logout: admission.upgrade.stoppedUpgradeLogout() }),
              ...(settingsUpdate === undefined ? {} : { settingsUpdate }),
              snapshot });
          } catch (error) { primary = { error }; }
          try { database.close(); } catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { database, admission }); }
          if (primary !== undefined) throw primary.error;
        }
        return machine.machine.prepareFixedLayoutPublication(FixedLayoutIntentSchema.parse({ schemaVersion: 1, operationId: operation.operationId,
          installationId: machine.locator.installationId, sourceWorkspace, targetWorkspace, phase: "moving",
          data: fixedLayoutEntries(machine.stateRoot), control: fixedLayoutEntries(join(sourceWorkspace, ".tracker", "control")),
          bindings: machine.machine.fixedLayoutBindings(targetWorkspace), profiles }), sources);
      });
    });
  }
  if (publication === undefined) throw new Error("fixed-layout-publication-required");
  await lifetime.transferFixedLayout(publication);
  await withStoppedMachineStorage(targetWorkspace, lifetime, activateFixedLayoutProfiles);
}

export function createStartupPersonStores(dependencies: StartupPersonStoreDependencies) {
  return Object.freeze({
    resumePendingAutomaticRestore: resumePendingAutomaticRestore.bind(undefined, dependencies),
    restoreNewestPersonBackup: restoreNewestPersonBackup.bind(undefined, dependencies),
    upgradeRegisteredPersonStores: upgradeRegisteredPersonStores.bind(undefined, dependencies),
    initializeRegisteredPersonStores: initializeRegisteredPersonStores.bind(undefined, dependencies),
    prepareApplicationDataWorkspace: prepareApplicationDataWorkspace.bind(undefined, dependencies),
  });
}
