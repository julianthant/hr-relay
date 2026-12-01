import { acquireEntrypointAdmission } from "../../storage/admission/bootstrap-admission.js";
import { createCredentialSecretSource, readAdmittedProfileIdentity } from "../../runtime/settings/settings-runtime.js";
import { assertMaintenanceCustodyAvailable, maintenanceCustodyAvailable, StorageMaintenanceCustodyUnavailableError } from "../../storage/maintenance/custody-availability.js";
import { createSessionBackups } from "../../storage/maintenance/session-backups.js";
import { hasPendingShutdownBackupRetirement, resumeShutdownBackupRetirement } from "../../storage/maintenance/clean-shutdown-backups.js";
import type { CredentialStore } from "../../../models/config/credential-store.js";
import type { DebugEvent } from "../../../models/events/timeline.js";
import type { HostConfigFacts } from "../../../models/config/host-display.js";
import { ERROR_CATALOG, ErrorCatalogCodeSchema, type ErrorCatalogCode } from "../../../models/failures/error-catalog.js";
import { LogoutOperationSchema,type LogoutOperation } from "../../../models/profiles/profile.js";
import type { ProfileBusyCounts } from "../../../models/profiles/public-profile.js";
import { runClaim } from "../../../models/run/record.js";
import { createChatGptAccountService } from "../../accounts/chatgpt-account-service.js";
import type { ProfileOnboardingDuoProvider } from "../../profiles/onboarding-duo.js";
import { ProfileSessionRefusedError } from "../../profiles/profile-errors.js";
import { createProfileSession } from "../../profiles/profile-session.js";
import { createProfileRegistry } from "../../profiles/registry.js";
import { requireLifecycleApplied,RunRecordService } from "../../runs/lifecycle/run-record-service.js";
import { reconcileExitedWorker,reconcileStoppedLogout,reconcileStoppedStartupCrash,StartupCrashRecoveryRefusedError } from "../../runs/lifecycle/startup-crash-recovery.js";
import { profileBrowserClosure } from "../../runtime/browser/profile-browser-closure.js";
import { activeSettingsConfig,activeSettingsRuntimeIdentity,readBootSettings } from "../../runtime/settings/settings-runtime.js";
import { isOfflineMaintenanceOperationActive,OfflineMaintenanceOperationUnavailableError,offlineMaintenanceWorkspace,RuntimeLifetimeLock,type OfflineMaintenanceOperation } from "../../storage/admission/lifetime-lock.js";
import { appendLocalDebug } from "../../storage/events/local-debug-log.js";
import { readPrivateFile,withOperationProof } from "../../storage/configuration/credential-safe-file.js";
import { assertCredentialStoreOwner,createCredentialStore,type CredentialStoreHooks } from "../../storage/configuration/credential-store.js";
import { prepareStoppedBackupClosure,probeRestoreProfileBrowsersClosed,ProfileRestoreBrowserCustodyUnprovedError,type StoppedBackupClosure } from "../../storage/maintenance/profile-inventory.js";
import { assertStoppedProfileResourcesClosed } from "../../storage/maintenance/profile-custody.js";
import { fsyncPath,writePrivateStage } from "../../storage/private-path.js";
import { hasUnprovedSourceClosure,retainAuthoritySourceClosure } from "../../storage/source-closure.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../storage/sqlite/migrations.js";
import { rebuildRuntimeIsolation, runtimeProfile } from "../config/runtime-isolation.js";
import { composeProfileSettings } from "./dashboard/settings.js";
import { assertProfileBrowserRoot,composeProfileClosureInventory } from "./profile-credential-inventory.js";

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync,existsSync,mkdirSync,openSync,readdirSync,readFileSync,renameSync,rmSync } from "node:fs";
import { createDebugEventWriter } from "../../logs/debug-events.js";
import { appendEmergencyFault, withEmergencyTimelineWriter } from "../../logs/emergency-faults.js";
import { dirname,join,resolve } from "node:path";
import { z } from "zod";
import { SETTINGS_CATALOG } from "../../../models/config/catalog.js";
import type { RuntimeIsolation } from "../../../models/config/define-runtime-isolation.js";

import {type WorkerPoolMember } from "../../../models/run/worker-slot.js";
import {LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { personStartupTransition,PersonStartupStandingRefusedError,UNCHECKED_STARTUP_STANDING,type HeldStartupStanding,type PersonStartupEvent,type PersonStartupStanding } from "../../../rules/storage/person-startup-standing.js";
import { systemClock,type Clock } from "../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { createRunQueueProjection } from "../../runs/projections/run-queue-projection.js";
import { OfflineSpanRootRepairService,type SpanRootRepairReport } from "../../runs/recovery/span-root-repair.js";
import { findRunHolder, PERSON_STORE_SIGN_IN_REQUIRED, selectPersonStores } from "../../transports/cli/person-stores.js";
import { createNativeBrowserProbe } from "../../runtime/browser/native-browser.js";
import { requireStoppedPool, type WorkerPool } from "../../runtime/workers/worker-pool.js";
import { requireRuntimeAdmission } from "../../storage/admission/admission-identity.js";
import { acquireRecoveryRuntimeRestore,RuntimeAdmission as StorageAdmission,type RuntimeAdmission } from "../../storage/admission/admission.js";
import { reclaimStartupArtifactStages } from "../../storage/artifacts/content-addressed-artifact-writer.js";
import { takeCanonicalCredentialStartupStageRepairs } from "../../storage/configuration/canonical-credential-store.js";
import { reconcileStartupAuthorityStages } from "../../storage/sqlite/backup-service.js";
import { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { AuthorityFormatUnsupportedError, AuthorityWriterBusyError } from "../../storage/sqlite/authority-errors.js";
import { doctorAuthorityStorage, OfflineAuthorityRestoreService, summarizeSpanAuthorityReconciliation } from "../../storage/sqlite/index.js";

import { resumeAutomaticAuthorityRestore } from "../../storage/sqlite/offline-restore.js";
import { withReusableReadonlyAuthoritySnapshots } from "../../storage/sqlite/readonly-authority-snapshot.js";
import { type StorageDoctorReport } from "../../storage/sqlite/recovery-contracts.js";
import { createTransactionHistory } from "../../storage/sqlite/transaction-history.js";
import { resolveConfigWithProvenance } from "../config/resolve.js";
import { DESCRIPTORS,READABLE_WORKFLOW_MODULES,descriptorSetHash,SERVER_REGISTRY,workflowQueueCapabilities } from "../registries/workflow-registry.js";

import { lstatSync } from "node:fs";
import { ConfigSnapshotRecordSchema } from "../../../models/config/snapshot.js";
import { readAuthorityRestoreJournal,recoverFixedLayoutPublication,withDefaultLayoutSource,type FixedLayoutPublication } from "../../storage/admission/installation.js";
import { file as layoutFile,hash as layoutHash } from "../../storage/maintenance/existing-data-backup-files.js";
import { activateFixedLayoutProfiles,assertFixedLayoutSourceFence,createFixedLayoutDirectory,fixedLayoutEntries,FixedLayoutIntentSchema,FixedLayoutRefusedError,fixedLayoutOutputPaths,fixedLayoutUnfinished,readFixedLayoutIntent,type FixedLayoutActivation } from "../../storage/maintenance/fixed-layout.js";
import { bindErrorOrigin,causeChainToken,serializeErrorCauses } from "../../../models/failures/error-origins.js";



export interface StorageCommandOutcome {
  readonly output: string;
  readonly exitCode: number;
}

async function withStoppedMachineStorage<Result>(workspace: string, lifetime: RuntimeLifetimeLock,
  work: (machine: RuntimeAdmission, owned: RuntimeAdmission[]) => Promise<Result>): Promise<Result> {
  const machine = StorageAdmission.acquireStoppedMachineControlMaintenance(workspace, lifetime), owned: RuntimeAdmission[] = [];
  let outcome: { value: Result } | undefined, primary: { error: unknown } | undefined;
  try {
    await machine.upgradeBrowserRoots(createNativeBrowserProbe, systemClock);
    outcome = { value: await work(machine, owned) };
  }
  catch (error) { primary = { error }; }
  if (primary !== undefined && hasUnprovedSourceClosure(primary.error)) {
    machine.retainSourceClosure(primary.error);
    throw retainAuthoritySourceClosure([primary.error], { admission: { machine, owned } });
  }
  const failures: unknown[] = [];
  for (const child of owned) try { child.release(); } catch (error) { failures.push(error); }
  if (failures.length === 0) try { machine.release(); } catch (error) { failures.push(error); }
  if (failures.length !== 0) {
    const failure = retainAuthoritySourceClosure(primary === undefined ? failures : [primary.error, ...failures], { admission: { machine, owned } });
    lifetime.retainSourceClosure(failure); throw failure;
  }
  if (primary !== undefined) throw primary.error;
  if (outcome === undefined) throw new Error("storage-startup-result-missing");
  return outcome.value;
}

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

const buildVersion = () => z.object({ version: z.string() }).parse(JSON.parse(readFileSync(new URL("../../../../package.json", import.meta.url), "utf8"))).version;

const SLOW_READ_REPORT_INTERVAL_MS = 60_000;

export function createSlowOperationEvents(category: "boot" | "http" | "worker", clock: Clock) {
  type Sample = Readonly<{ name: string; durationMs: number; omitted?: number }>;
  const pending: Sample[] = [];
  let lastReadReport = -Infinity, omittedReads = 0, worstReadMs = 0;
  type TimingEvent = Omit<DebugEvent, "build" | "pid" | "pinned">;
  let emit: ((input: TimingEvent) => unknown) | undefined;
  const deliver = (operation: Sample): void => {
    try {
      emit?.({ category, phase: "settled", area: "storage", reason: "slow-operation", code: operation.name,
        durationMs: operation.durationMs, ...(operation.omitted === undefined ? {} : { omitted: operation.omitted }), correlationId: randomUUID() });
    } catch { /* a debug row never changes the storage operation */ }
  };
  return Object.freeze({
    hook(operation: Readonly<{ name: string; durationMs: number }>) {
      let sample: Sample = operation;
      if (operation.name === "read-snapshot") {
        const now = clock.monotonicMs();
        worstReadMs = Math.max(worstReadMs, operation.durationMs);
        if (now - lastReadReport < SLOW_READ_REPORT_INTERVAL_MS) { omittedReads++; return; }
        sample = { ...operation, durationMs: worstReadMs, omitted: omittedReads || undefined };
        lastReadReport = now;
        worstReadMs = 0;
        omittedReads = 0;
      }
      if (emit === undefined) pending.push(sample);
      else deliver(sample);
    },
    attach(debugEvents: { emit(input: TimingEvent): unknown }) {
      emit = input => debugEvents.emit(input);
      for (const operation of pending.splice(0)) deliver(operation);
    },
  });
}

function attachStorageSlowOperations(slow: ReturnType<typeof createSlowOperationEvents>, database: AuthorityDatabase, clock: Clock, stateRoot: string): void {
  const build = buildVersion();
  slow.attach(createDebugEventWriter({ repository: withEmergencyTimelineWriter(database.authority.timelineEvents, { stateRoot, clock, build }), clock, build }));
}

/** Error text can carry input, so the boot log gets a leading kebab-case token plus closed cause rows (class, code, SQLite result code, frames). */
function logRefusalReason(stateRoot: string, refusal: Error & { code: string }, area: string, clock: Clock): void {
  const reason = causeChainToken(refusal.cause) ?? "unnamed-cause";
  // The refusal is already held for the person; a boot log that cannot be written must not turn it into a boot failure.
  try {
    const build = buildVersion(), now = clock.now();
    appendEmergencyFault({ stateRoot, build, code: refusal.code, error: new Error(reason), now, area, reason });
    for (const cause of serializeErrorCauses(refusal.cause)) {
      const diagnostic = new Error(cause.name);
      diagnostic.stack = cause.stack;
      appendEmergencyFault({ stateRoot, build, code: cause.code, error: diagnostic, now, area, reason: cause.reason });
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

function logHeldPerson(workspace: string, refusal: unknown, area: string, clock: Clock): void {
  const coded = codedHeldRefusal(refusal);
  if (coded === undefined) return;
  logRefusalReason(join(workspace, rebuildRuntimeIsolation.stateRoot), coded, area, clock);
}

function logDrainRefusal(stateRoot: string, reason: () => string, clock: Clock): void {
  try {
    const token = reason();
    appendEmergencyFault({ stateRoot, build: buildVersion(), code: "RUNTIME_CUSTODY_UNCERTAIN", error: new Error(token), now: clock.now(), area: "profile-work-drain", reason: token });
  } catch { /* the drain refusal still reaches the caller */ }
}

/** Each person's startup standing for one runtime lifetime; boot continues for everyone who is not held. */
const startupStandings = new WeakMap<object, Map<string, PersonStartupStanding>>();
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

function startupHolds(standings: ReadonlyMap<string, PersonStartupStanding>): HeldStartupStanding[] {
  return [...standings.values()].filter((standing): standing is HeldStartupStanding => standing.standing === "held");
}

export class StartupProjectionRepairError extends Error {
  readonly code = "STORAGE_PROFILE_PROJECTION_REPAIR_FAILED";
  constructor(cause: unknown) { super(ERROR_CATALOG.STORAGE_PROFILE_PROJECTION_REPAIR_FAILED.text, { cause }); this.name = "StartupProjectionRepairError"; }
}

export async function resumePendingAutomaticRestore(workspace: string, lifetime: RuntimeLifetimeLock): Promise<void> {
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

async function repairRegisteredPerson(workspace: string, lifetime: RuntimeLifetimeLock, profileId: string, clock: Clock, inspection: unknown): Promise<void> {
  lifetime.assertHeld();
  assertMaintenanceCustodyAvailable("restore");
  const classification = await withStoppedMachineStorage(workspace, lifetime, async machine => AuthorityDatabase.classifyStartupFailure(machine, profileId));
  if (classification.kind === "version-skew") throw classification.error;
  if (classification.kind === "intact") throw inspection;
  if (classification.kind === "missing-run-search-projection") {
    try {
      await withStoppedMachineStorage(workspace, lifetime, async (machine, owned) => {
        const operation = machine.maintenanceOperation(), admission = machine.admitStoppedProfileRepair(profileId, operation);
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
    const operation = machine.maintenanceOperation(), admission = machine.admitStoppedProfileRepair(profileId, operation);
    owned.push(admission);
    await restoreNewestPersonBackup(admission, operation, clock);
  });
}

export async function restoreNewestPersonBackup(admission: RuntimeAdmission, operation: OfflineMaintenanceOperation, clock: Clock) {
  admission.assertOfflineMaintenance(operation);
  assertMaintenanceCustodyAvailable("restore");
  const context = admission.readInstallationContext(); if (context === undefined) throw new Error("automatic-repair-installation-required");
  const credentials = createCredentialStore({ admission, stateRoot: admission.stateRoot });
  const service = new OfflineAuthorityRestoreService(profileBrowserClosure, admission, { authorityPath: join(admission.stateRoot, "state.db"),
    suspectDirectory: join(admission.stateRoot, "backups", "suspects"), busyTimeoutMs: 250,
    processLockRoot: join(context.workspace, rebuildRuntimeIsolation.processLockRoot) },
    rebuildStagedProjections(admission.stateRoot, "startup", clock, admission), clock, undefined, credentials);
  return service.restoreNewest(operation);
}

async function recoverRegisteredPersonCrash(workspace: string, lifetime: RuntimeLifetimeLock, profileId: string, clock: Clock): Promise<void> {
  await withStoppedMachineStorage(workspace, lifetime, async (machine, owned) => {
    const admission = machine.admitStoppedProfileRepair(profileId, machine.maintenanceOperation()); owned.push(admission);
    let database: AuthorityDatabase | undefined, primary: { error: unknown } | undefined;
    try {
      await probeRestoreProfileBrowsersClosed(admission, join(workspace, rebuildRuntimeIsolation.processLockRoot), machine.maintenanceOperation(), clock, profileBrowserClosure);
      const slowOperations = createSlowOperationEvents("boot", clock);
      slowOperations.attach({ emit: ({ correlationId: _correlationId, ...event }) =>
        appendLocalDebug({ stateRoot: machine.stateRoot, build: buildVersion(), now: clock.now(), event: { ...event, pinned: false } }) });
      database = AuthorityDatabase.openStoppedStartupRecovery(admission, clock, slowOperations.hook);
      const lifecycle = new RunRecordService({ database, clock, ids: { uuid: randomUUID },
        publishQueued: () => { throw new Error("startup-crash-recovery-cannot-enqueue"); } });
      reconcileStoppedStartupCrash({ machine, admission, database, lifecycle, clock, lock: lifetime });
    } catch (error) { primary = { error }; }
    if (primary !== undefined && hasUnprovedSourceClosure(primary.error)) throw retainAuthoritySourceClosure([primary.error], { admission, ...(database === undefined ? {} : { database }) });
    try { database?.close(); } catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { admission, ...(database === undefined ? {} : { database }) }); }
    if (primary !== undefined) throw primary.error instanceof StartupCrashRecoveryRefusedError ? primary.error : new StartupCrashRecoveryRefusedError(primary.error);
  });
}

/** The storage command a detached quit-time backup finisher runs: `storage finish-shutdown-backup <workspace> <profileId>...`. */
export const FINISH_SHUTDOWN_BACKUP = "finish-shutdown-backup";

export type ShutdownBackup = (workspace: string, lifetime: RuntimeLifetimeLock, clock: Clock) => Promise<void>;

function shutdownBackupPeople(machine: RuntimeAdmission, lifetime: RuntimeLifetimeLock) {
  // A person held at startup was never opened this run and keeps their pre-upgrade backup; their store may still be at an older schema.
  const standings = startupStandings.get(lifetime);
  return machine.readProfileRegistry().profiles.filter(profile => profile.lifecycle === "ready" && profile.credentialState === "saved" && !isStartupHeld(standings, profile.profileId));
}

/** `only` limits the backup to the people a stopping dashboard handed to its finisher. */
export async function backupRegisteredPeopleAtCleanShutdown(workspace: string, lifetime: RuntimeLifetimeLock,
  clock: Clock = systemClock, only?: ReadonlySet<string>): Promise<void> {
  lifetime.assertHeld();
  if (!existsSync(join(workspace, ".tracker", "control", "installation.json"))) throw new Error("shutdown-backup-installation-missing");
  try {
    await withStoppedMachineStorage(workspace, lifetime, async (machine, owned) => {
      const operation = machine.maintenanceOperation(); operation.consume();
      const ready = shutdownBackupPeople(machine, lifetime).filter(profile => only === undefined || only.has(profile.profileId));
      if (ready.length !== 0) assertMaintenanceCustodyAvailable("backup");
      for (const row of ready) {
        if (hasPendingShutdownBackupRetirement(join(machine.stateRoot, "profiles", row.profileId))) {
          const repair = machine.admitStoppedProfileRepair(row.profileId, operation); owned.push(repair);
          await resumeShutdownBackupRetirement(repair, clock);
        }
        const admission = machine.admitStoppedProfileBackup(row.profileId, operation); owned.push(admission);
        assertStoppedProfileResourcesClosed(AuthorityDatabase.readProfileMaintenanceInventory(admission));
        const processLockRoot = join(workspace, rebuildRuntimeIsolation.processLockRoot);
        const closure = await prepareStoppedBackupClosure(profileBrowserClosure, admission, operation, clock, processLockRoot);
        const { backupStoppedAuthority } = await import("../../storage/maintenance/upgrade.js");
        const report = await backupStoppedAuthority(closure, admission, admission.stateRoot, clock, processLockRoot, operation, "graceful-drain");
        const manifest = report.manifests.at(-1); if (manifest === undefined) throw new Error("shutdown-backup-result-missing");
        const backupPath = join(admission.stateRoot, "backups", "authority", manifest.backupFileName);
        assertStoppedProfileResourcesClosed(AuthorityDatabase.readProfileMaintenanceInventory(admission));
        const { retainCleanShutdownBackups } = await import("../../storage/maintenance/clean-shutdown-backups.js");
        await retainCleanShutdownBackups(admission, clock, { manifestPath: `${backupPath}.manifest.json`, backupPath, manifest });
      }
    });
  } catch (error) {
    if (error instanceof StorageMaintenanceCustodyUnavailableError && error.constructor === StorageMaintenanceCustodyUnavailableError && error.cause === undefined && !hasUnprovedSourceClosure(error)) throw error;
    throw new AutomaticShutdownBackupError(error);
  }
}

const pendingShutdownBackupPath = (workspace: string) => join(workspace, rebuildRuntimeIsolation.stateRoot, "shutdown-backup.pending.json");

/** Records the people whose quit-time backup is unfinished; whoever next holds the lifetime lock completes it. */
export function writePendingShutdownBackup(workspace: string, people: readonly string[]): void {
  const path = pendingShutdownBackupPath(workspace), directory = dirname(path), stage = `${path}.stage`;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  rmSync(stage, { force: true });
  writePrivateStage(stage, Buffer.from(JSON.stringify({ people })));
  renameSync(stage, path);
  fsyncPath(directory);
}

/** A quit adds its people to any record a finisher or start has not completed yet, so no earlier quit's people are dropped. */
export function addPendingShutdownBackup(workspace: string, people: readonly string[]): void {
  writePendingShutdownBackup(workspace, [...new Set([...readPendingShutdownBackup(workspace) ?? [], ...people])]);
}

/** Whether a quit-time backup is unfinished: its finisher, or a start completing it, may hold the lifetime lock. */
export function hasPendingShutdownBackup(workspace: string): boolean {
  return existsSync(pendingShutdownBackupPath(workspace));
}

export function readPendingShutdownBackup(workspace: string): ReadonlySet<string> | undefined {
  const path = pendingShutdownBackupPath(workspace);
  if (!existsSync(path)) return undefined;
  return new Set(z.strictObject({ people: z.array(z.uuid()).min(1) }).parse(JSON.parse(readFileSync(path, "utf8"))).people);
}

export function removePendingShutdownBackup(workspace: string): void {
  rmSync(pendingShutdownBackupPath(workspace), { force: true });
  fsyncPath(dirname(pendingShutdownBackupPath(workspace)));
}

/**
 * The quit-time backup of the stopped store runs in a detached process so the dashboard exits at once. The finisher takes the
 * lifetime lock this process releases, so it never runs beside a dashboard; a killed finisher leaves no manifest, so nothing counts.
 */
export function detachedShutdownBackup(launch: Readonly<{ command: string; prefixArgs: readonly string[]; environment: NodeJS.ProcessEnv; cwd: string }>,
  spawnProcess: typeof spawn = spawn): ShutdownBackup {
  return async (workspace, lifetime) => {
    lifetime.assertHeld();
    if (!existsSync(join(workspace, ".tracker", "control", "installation.json"))) throw new Error("shutdown-backup-installation-missing");
    try {
      const people = await withStoppedMachineStorage(workspace, lifetime, machine => Promise.resolve(shutdownBackupPeople(machine, lifetime).map(profile => profile.profileId)));
      if (people.length === 0) return;
      assertMaintenanceCustodyAvailable("backup");
      addPendingShutdownBackup(workspace, people);
      const logDirectory = join(workspace, rebuildRuntimeIsolation.stateRoot, "logs");
      mkdirSync(logDirectory, { recursive: true, mode: 0o700 });
      const log = openSync(join(logDirectory, "shutdown-backup.log"), "a", 0o600);
      try {
        const child = spawnProcess(launch.command, [...launch.prefixArgs, "storage", FINISH_SHUTDOWN_BACKUP, workspace, ...people],
          { cwd: launch.cwd, env: launch.environment, detached: true, stdio: ["ignore", log, log] });
        await once(child, "spawn");
        child.unref();
      } finally { closeSync(log); }
    } catch (error) {
      if (error instanceof StorageMaintenanceCustodyUnavailableError && error.constructor === StorageMaintenanceCustodyUnavailableError && error.cause === undefined && !hasUnprovedSourceClosure(error)) throw error;
      throw new AutomaticShutdownBackupError(error);
    }
  };
}

export class AutomaticShutdownBackupError extends Error {
  readonly code = "STORAGE_AUTOMATIC_BACKUP_FAILED";
  constructor(cause: unknown) { super(ERROR_CATALOG.STORAGE_AUTOMATIC_BACKUP_FAILED.text, { cause }); this.name = "AutomaticShutdownBackupError"; }
}

export async function upgradeRegisteredPersonStores(workspace: string, lifetime: RuntimeLifetimeLock,
  hostFacts: HostConfigFacts, clock: Clock = systemClock): Promise<void> {
  return AuthorityDatabase.withUpgradeInspections(() => inspectAndUpgradeRegisteredPersonStores(workspace, lifetime, hostFacts, clock));
}

function logStartupUpgradeStage(workspace: string, clock: Clock, stage: string): void {
  // A full or unavailable diagnostic log must not interrupt stopped maintenance.
  try {
    appendLocalDebug({ stateRoot: join(workspace, rebuildRuntimeIsolation.stateRoot), build: buildVersion(), now: clock.now(),
      event: { category: "boot", phase: "started", area: "profile-startup-upgrade", reason: stage, pinned: false } });
  } catch { /* best effort */ }
}

async function inspectAndUpgradeRegisteredPersonStores(workspace: string, lifetime: RuntimeLifetimeLock, hostFacts: HostConfigFacts, clock: Clock): Promise<void> {
  lifetime.assertHeld();
  if (!existsSync(join(workspace, ".tracker", "control", "installation.json"))) return;
  const standings = startupStandingsFor(lifetime);
  const areas = { "upgrade-inspection": "profile-startup-inspection", upgrade: "profile-startup-upgrade", "upgrade-readback": "profile-startup-readback" } as const;
  const hold = (profileId: string, error: unknown, step: keyof typeof areas): void => {
    if (machineWideStartupFailure(error)) throw error;
    const refusal = new RegisteredPersonUpgradeRefusedError(error);
    if (advanceStartupStanding(standings, profileId, { type: "step-failed", step, code: refusal.code, cause: refusal })) {
      logRefusalReason(join(workspace, rebuildRuntimeIsolation.stateRoot), refusal, areas[step], clock);
    }
  };
  try {
    const profiles = await withStoppedMachineStorage(workspace, lifetime, async machine => {
      if (machine.requiresFlatStoreMigration()) return [];
      return machine.readStartupProfileIds().flatMap(profileId => {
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
          const { upgradeProfileAtStartup } = await import("../../storage/maintenance/upgrade.js");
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

async function prepareStartupUpgrades(workspace: string, lifetime: RuntimeLifetimeLock, hostFacts: HostConfigFacts,
  clock: Clock, standings: Map<string, PersonStartupStanding>) {
  const { stateRoot, profiles } = await withStoppedMachineStorage(workspace, lifetime, async machine => ({ stateRoot: machine.stateRoot,
    profiles: machine.requiresFlatStoreMigration() ? [] : machine.readProfileRegistry().profiles.filter(row => row.lifecycle === "ready").map(row => row.profileId) }));
  let repaired = takeCanonicalCredentialStartupStageRepairs(lifetime);
  const reconcileStages = (machine: RuntimeAdmission, profileId: string) => {
    const operation = machine.maintenanceOperation();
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
        await repairRegisteredPerson(workspace, lifetime, profileId, clock, error);
        await withStoppedMachineStorage(workspace, lifetime, async machine => { reconcileStages(machine, profileId); });
      }
      catch (repair) {
        if (machineWideStartupFailure(repair)) throw new AggregateError([error, repair], "startup-inspection-and-repair-failed", { cause: repair });
        const refusal = repair instanceof AuthorityFormatUnsupportedError || repair instanceof StartupProjectionRepairError ? repair
          : new AutomaticPersonRepairRefusedError(new AggregateError([error, repair], "startup-inspection-and-repair-failed", { cause: repair }));
        advanceStartupStanding(standings, profileId, { type: "step-failed", step: "repair", code: refusal.code, cause: refusal });
        logHeldPerson(workspace, refusal, "profile-startup-repair", clock);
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
      const admission = machine.admitStoppedProfileRepair(profileId, machine.maintenanceOperation()); owned.push(admission);
      await resumeShutdownBackupRetirement(admission, clock);
    }
    return machine.requiresFlatStoreMigration() ? [] : machine.readPendingLogoutProfileIds();
  });
  await inspectAndUpgradeRegisteredPersonStores(workspace, lifetime, hostFacts, clock);
  return pendingLogouts;
}

async function prepareRegisteredPersonStores(workspace: string, lifetime: RuntimeLifetimeLock,
  hostFacts: HostConfigFacts, clock: Clock): Promise<readonly string[]> {
  lifetime.assertHeld();
  if (!existsSync(join(workspace, ".tracker", "control", "installation.json"))) return [];
  try {
    await resumePendingAutomaticRestore(workspace, lifetime);
    const standings = startupStandingsFor(lifetime);
    const pendingLogouts = await prepareStartupUpgrades(workspace, lifetime, hostFacts, clock, standings);
    if (pendingLogouts.length !== 0) {
      const logoutMachine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
      let logoutRuntime: ReturnType<typeof composeProfileRuntime> | undefined;
      let logoutFailure: { error: unknown } | undefined;
      try {
        logoutRuntime = composeProfileRuntime({ admission: logoutMachine, hostFacts, clock });
        for (const operation of logoutRuntime.session.logoutOperations()) {
          if (operation.phase === "complete" || isStartupHeld(standings, operation.profileId)) continue;
          logoutRuntime.session.resumeLogout(operation.operationId);
          await logoutRuntime.awaitClosurePreparation(operation.profileId);
          logoutRuntime.session.resumeLogout(operation.operationId);
        }
      } catch (error) { logoutFailure = { error }; }
      if (logoutFailure !== undefined && hasUnprovedSourceClosure(logoutFailure.error)) throw retainAuthoritySourceClosure([logoutFailure.error], { admission: { logoutMachine, logoutRuntime } });
      try { await logoutRuntime?.close(); logoutMachine.release(); }
      catch (error) { throw retainAuthoritySourceClosure(logoutFailure === undefined ? [error] : [logoutFailure.error, error], { admission: { logoutMachine, logoutRuntime } }); }
      if (logoutFailure !== undefined) throw logoutFailure.error;
    }
    const { registrationProofs, readyReenrolCommits } = await withStoppedMachineStorage(workspace, lifetime, async machine => {
      if (machine.requiresFlatStoreMigration()) return { registrationProofs: undefined, readyReenrolCommits: [] };
      const registrationProofs = await machine.captureStartupRegistrationProofs();
      // Onboarding may change the operations directory. In that case read it after recovery.
      const readyReenrolCommits = registrationProofs.length === 0 ? machine.readDuoReenrolCommitProfileIds() : undefined;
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
    const reenrolCommits = readyReenrolCommits ?? await withStoppedMachineStorage(workspace, lifetime, async machine => machine.requiresFlatStoreMigration() ? [] : machine.readDuoReenrolCommitProfileIds());
    if (reenrolCommits.length !== 0) {
      const commitMachine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
      let commits: ReturnType<typeof createProfileSession> | undefined;
      let commitFailure: { error: unknown } | undefined;
      try {
        commits = createProfileSession({ machineRoot: commitMachine.stateRoot, admission: commitMachine, clock });
        for (const unproved of commits.reconcileDuoReenrolCommits()) {
          advanceStartupStanding(standings, unproved.profileId, { type: "step-failed", step: "duo-reenrol", code: unproved.error.code, cause: unproved.error });
          logHeldPerson(workspace, unproved.error, "profile-startup-duo-reenrol", clock);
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
        if (machine.requiresFlatStoreMigration()) return [];
        const pending = new Set(machine.readPendingLogoutProfileIds());
        const registered = machine.readProfileRegistry().profiles.filter(row => row.lifecycle === "ready"
          && !pending.has(row.profileId) && !isStartupHeld(standings, row.profileId)).map(row => row.profileId);
        upgradeStarted = true;
        const { upgradeProtectedSettings } = await import("../../storage/maintenance/protected-settings-upgrade.js");
        const operation = machine.maintenanceOperation(), processLockRoot = join(workspace, rebuildRuntimeIsolation.processLockRoot);
        for (const profileId of registered) {
          const person = machine.readProfileRegistry().profiles.find(row => row.profileId === profileId);
          if (person === undefined) throw new Error("protected-settings-upgrade-profile-missing");
          if (person.credentialState !== "saved") continue;
          try {
            const admission = machine.admitStoppedProfileSettingsUpgrade(profileId, operation); owned.push(admission);
            await withReusableReadonlyAuthoritySnapshots(() => upgradeProtectedSettings(
              admission, profileBrowserClosure, operation, clock, processLockRoot, READABLE_WORKFLOW_MODULES.map(module => module.descriptor)));
          } catch (error) {
            if (hasUnprovedSourceClosure(error)) throw error;
            advanceStartupStanding(standings, profileId, { type: "step-failed", step: "settings-upgrade", code: heldStepCode(error), cause: error });
            logHeldPerson(workspace, error, "profile-startup-settings-upgrade", clock);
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

export async function initializeRegisteredPersonStores(workspace: string, lifetime: RuntimeLifetimeLock,
  hostFacts: HostConfigFacts, clock: Clock = systemClock): Promise<void> {
  await AuthorityDatabase.withUpgradeInspections(() => withReusableReadonlyAuthoritySnapshots(
    () => initializePersonStores(workspace, lifetime, hostFacts, clock)));
}

async function initializePersonStores(workspace: string, lifetime: RuntimeLifetimeLock,
  hostFacts: HostConfigFacts, clock: Clock): Promise<void> {
  const registered = await prepareRegisteredPersonStores(workspace, lifetime, hostFacts, clock);
  const standings = startupStandingsFor(lifetime);
  for (const profileId of registered) {
    try { await recoverRegisteredPersonCrash(workspace, lifetime, profileId, clock); }
    catch (error) {
      if (machineWideStartupFailure(error)) throw error;
      advanceStartupStanding(standings, profileId, { type: "step-failed", step: "crash-recovery", code: heldStepCode(error), cause: error });
      logHeldPerson(workspace, error, "profile-startup-crash-recovery", clock);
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

export class AutomaticPersonRepairRefusedError extends Error {
  readonly code = "STORAGE_AUTOMATIC_REPAIR_REFUSED";
  constructor(cause: unknown) { super(ERROR_CATALOG.STORAGE_AUTOMATIC_REPAIR_REFUSED.text, { cause }); this.name = "AutomaticPersonRepairRefusedError"; }
}

export async function prepareApplicationDataWorkspace(sourceWorkspace: string, targetWorkspace: string, lifetime: RuntimeLifetimeLock,
  hostFacts: HostConfigFacts, clock: Clock = systemClock): Promise<void> {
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
      await resumePendingAutomaticRestore(sourceWorkspace, lifetime);
      await withStoppedMachineStorage(sourceWorkspace, lifetime, async convert => {
        if (convert.requiresFlatStoreMigration()) await convert.startCleanFlatStore(profileBrowserClosure);
      });
      await withStoppedMachineStorage(sourceWorkspace, lifetime, async control => {
        const { upgradeStoppedMachineControl } = await import("../../storage/maintenance/upgrade.js");
        const { composeStoppedControlCredentialInventory } = await import("./profile-credential-inventory.js");
        await upgradeStoppedMachineControl(control, { plan: false, hostFacts }, clock, composeStoppedControlCredentialInventory, createNativeBrowserProbe);
      });
      await prepareRegisteredPersonStores(sourceWorkspace, lifetime, hostFacts, clock);
      // The layout moves every person at the current schema, so one held person stops the move with their own refusal.
      const [held] = startupHolds(startupStandingsFor(lifetime));
      if (held !== undefined) throw held.cause instanceof Error ? held.cause : new FixedLayoutRefusedError(held.cause);
      return withStoppedMachineStorage(sourceWorkspace, lifetime, async (machine, owned) => {
        const sources: Array<{ admission: RuntimeAdmission; closure: StoppedBackupClosure }> = [], profiles: FixedLayoutActivation[] = [];
        const operation = machine.maintenanceOperation();
        for (const profileId of machine.readStartupProfileIds()) {
          const admission = await machine.forStoppedProfileLayout(profileBrowserClosure, profileId, operation, clock, hostFacts);
          owned.push(admission);
          const processLockRoot = join(sourceWorkspace, rebuildRuntimeIsolation.processLockRoot);
          const closure = await prepareStoppedBackupClosure(profileBrowserClosure, admission, operation, clock, processLockRoot);
          sources.push({ admission, closure });
          const { backupStoppedAuthority } = await import("../../storage/maintenance/upgrade.js");
          const backup = await backupStoppedAuthority(closure, admission, admission.stateRoot, clock, processLockRoot, operation, "schema-migration");
          const manifest = backup.manifests[0];
          if (backup.manifests.length !== 1 || manifest === undefined || manifest.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION) throw new Error("fixed-layout-current-backup-required");
          const slowOperations = createSlowOperationEvents("http", clock);
          const database = AuthorityDatabase.openFixedLayoutSource(machine, admission, clock, slowOperations.hook);
          attachStorageSlowOperations(slowOperations, database, clock, admission.stateRoot);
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
              ...(admission.stoppedUpgradeLogout() === undefined ? {} : { logout: admission.stoppedUpgradeLogout() }),
              ...(settingsUpdate === undefined ? {} : { settingsUpdate }),
              snapshot });
          } catch (error) { primary = { error }; }
          try { database.close(); } catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { database, admission }); }
          if (primary !== undefined) throw primary.error;
        }
        return machine.prepareFixedLayoutPublication(FixedLayoutIntentSchema.parse({ schemaVersion: 1, operationId: operation.operationId,
          installationId: machine.locator.installationId, sourceWorkspace, targetWorkspace, phase: "moving",
          data: fixedLayoutEntries(machine.stateRoot), control: fixedLayoutEntries(join(sourceWorkspace, ".tracker", "control")),
          bindings: machine.fixedLayoutBindings(targetWorkspace), profiles }), sources);
      });
    });
  }
  if (publication === undefined) throw new Error("fixed-layout-publication-required");
  await lifetime.transferFixedLayout(publication);
  await withStoppedMachineStorage(targetWorkspace, lifetime, activateFixedLayoutProfiles);
}

export class RuntimeCustodyUncertainError extends AggregateError {
  readonly code = "RUNTIME_CUSTODY_UNCERTAIN";
  constructor(causes: readonly unknown[]) {
    super(causes, ERROR_CATALOG.RUNTIME_CUSTODY_UNCERTAIN.text, { cause: causes[0] });
    this.name = "RuntimeCustodyUncertainError";
  }
}
bindErrorOrigin(RuntimeCustodyUncertainError, "runtime-custody-uncertain");

/** Counts, never values, of each custody kind that holds a person's closure open; any count above zero is busy. */
function profileResourceCustodyHolds(before: ReturnType<AuthorityDatabase["readProfileResourceCustody"]>): ProfileBusyCounts {
  return { runs: before.runs.filter(run => run.lifecycle.state !== "terminal" && run.pause?.state !== "paused").length,
    writes: before.writeIntents.filter(intent => intent.status !== "committed" && intent.status !== "observed-present").length,
    duo: before.duoLeases.filter(lease => lease.state === "held").length, artifacts: before.pendingArtifacts.length, children: 0, commands: 0 };
}

function activeCustodyCounts(holds: ProfileBusyCounts): ProfileBusyCounts | undefined {
  return Object.values(holds).some(count => count > 0) ? holds : undefined;
}

/** A boot-log reason token naming only the kinds that hold the closure open, e.g. busy-runs-1-artifacts-2. */
export function custodyHoldsReason(holds: ProfileBusyCounts): string {
  const named = Object.entries(holds).filter(([, count]) => count > 0).map(([kind, count]) => `${kind}-${String(count)}`);
  return (named.length === 0 ? "busy-none" : `busy-${named.join("-")}`).slice(0, 128).replace(/-+$/u, "");
}

/** The profile runtime's worker pool, or none before the dashboard composition builds it (then no worker process exists). */
type ProfileWorkerPool = Pick<WorkerPool, "snapshot" | "stopAll">;

export interface ProfileCommandActivity {
  hasUnquiescedWork(profileId: string): boolean;
  requestCancellation(profileId: string): void;
  awaitCancellation(): Promise<void>;
}

export function composeProfileActivity(input: Readonly<{
  commandActivities?: ReadonlySet<ProfileCommandActivity>;
  admission: RuntimeAdmission; database: AuthorityDatabase; clock: Clock;
  supervisor: ProfileWorkerPool | { readonly state: "not-constructed" };
  lifecycle: Pick<RunRecordService, "read" | "transition" | "pause">;
}>) {
  const profileId = input.admission.profileBinding.profileId;
  let shutdown = false;
  let drain: { state: "pending"; completion: Promise<void> } | { state: "complete" } | { state: "failed"; error: unknown } | undefined;
  const observe = (includeCommands = true, workerCustody: "all" | "claimed" = "all") => {
    input.admission.assertLive();
    const before = input.database.readProfileResourceCustody();
    const holds = profileResourceCustodyHolds(shutdown ? { ...before, runs: before.runs.filter(run => run.pause?.state !== "paused" && run.lifecycle.state !== "parked-write"),
      writeIntents: before.writeIntents.filter(intent => intent.status === "attempting" && !("runId" in intent && before.runs.some(run => run.envelope.runId === intent.runId && run.lifecycle.state === "parked-write"))) } : before);
    if (!("state" in input.supervisor)) holds.children = input.supervisor.snapshot().filter(member => member.state !== "exited"
      && (workerCustody === "all" || member.activity?.runId !== undefined)).length;
    const after = input.database.readProfileResourceCustody();
    if (canonicalJsonStringify(before) !== canonicalJsonStringify(after)) throw new Error("profile-resource-custody-changed");
    if (includeCommands) for (const activity of input.commandActivities ?? []) if (activity.hasUnquiescedWork(profileId)) holds.commands++;
    return holds;
  };
  const busy = (includeCommands = true) => activeCustodyCounts(observe(includeCommands)) !== undefined;
  return Object.freeze({
    /** The same holds hasUnquiescedWork tests, under the shutdown filter once shutdown is requested. */
    busyReason(requestedProfileId: string): string {
      if (requestedProfileId !== profileId) throw new Error("profile-resource-owner-mismatch");
      return drain?.state === "pending" ? "busy-drain-pending" : custodyHoldsReason(observe());
    },
    busyCounts(requestedProfileId: string): ProfileBusyCounts | undefined {
      if (requestedProfileId !== profileId) throw new Error("profile-resource-owner-mismatch");
      return activeCustodyCounts(observe());
    },
    assertDuoSwitchIdle(requestedProfileId: string): void {
      if (requestedProfileId !== profileId) throw new Error("profile-resource-owner-mismatch");
      if (drain?.state === "failed") throw drain.error;
      const busyCounts = activeCustodyCounts(observe(true, "claimed"));
      if (drain?.state === "pending" || busyCounts !== undefined) throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_BUSY", { busyCounts });
    },
    hasUnquiescedWork(requestedProfileId: string): boolean {
      if (requestedProfileId !== profileId) throw new Error("profile-resource-owner-mismatch");
      if (drain?.state === "failed") throw drain.error;
      return drain?.state === "pending" || busy();
    },
    requestShutdown(requestedProfileId: string): void {
      if (requestedProfileId !== profileId) throw new Error("profile-resource-owner-mismatch");
      if (drain !== undefined) return;
      shutdown = true;
      const failures: unknown[] = [], pending: Promise<void>[] = [];
      for (const activity of input.commandActivities ?? []) {
        try { activity.requestCancellation(profileId); } catch (error) { failures.push(error); }
        try { pending.push(activity.awaitCancellation()); } catch (error) { failures.push(error); }
      }
      pending.push((async () => {
        input.database.withAuthorityTransaction(repositories => {
          if (repositories.runs.admission().state === "open") {
            const runtime = repositories.runtimeConfig.get();
            if (runtime === undefined) throw new Error("application-runtime-unavailable");
            repositories.runs.holdAdmission({ commandId: randomUUID(), runtimeGeneration: runtime.generation, reason: "shutdown" });
          }
          for (const run of input.database.readApplicationActivity().runs) {
            if (run.lifecycle.state === "terminal" || run.lifecycle.state === "parked-write") continue;
            requireLifecycleApplied(input.lifecycle.pause({ commandId: randomUUID(), runId: run.envelope.runId, expectedVersion: run.version }));
          }
        });
        // Each child finishes or parks its run and its exit settles it; stopAll owns every wait.
        if ("state" in input.supervisor) {
          if (busy(false)) throw new Error("profile-resource-closure-unproved");
        } else requireStoppedPool(await input.supervisor.stopAll("shutdown"));
      })());
      const completion = Promise.allSettled(pending).then(results => {
        const errors: unknown[] = [...failures];
        for (const result of results) if (result.status === 'rejected') { const reason: unknown = result.reason; errors.push(reason); }
        if (errors.length) throw new AggregateError(errors, 'profile-resource-shutdown-unproved');
      });
      drain = { state: "pending", completion };
      void completion.then(() => { drain = { state: "complete" }; }, error => { drain = { state: "failed", error }; });
    },
    requestCancellation(requestedProfileId: string): void {
      if (requestedProfileId !== profileId) throw new Error("profile-resource-owner-mismatch");
      if (drain !== undefined) return;
      const failures: unknown[] = [], pending: Promise<void>[] = [];
      for (const activity of input.commandActivities ?? []) {
        try { activity.requestCancellation(profileId); } catch (error) { failures.push(error); }
        try { pending.push(activity.awaitCancellation()); } catch (error) { failures.push(error); }
      }
      try {
        for (const run of input.database.readProfileResourceCustody().runs) {
          try {
            const current = input.lifecycle.read(run.envelope.runId);
            if (current.state !== 'present') throw new Error('profile-run-custody-unavailable');
            if (current.run.lifecycle.state === 'terminal' || current.run.lifecycle.state === 'parked-write') continue;
            if (current.run.cancelRequested === true) continue;
            // Logout cancels a claimed run that stands alone; any other run pauses, so never-claimed work and run graphs resume after the next sign-in.
            const standalone = current.run.envelope.parent === undefined
              && input.database.authority.runs.listChildren(current.run.envelope.runId).every(child => child.lifecycle.state === 'terminal');
            if (runClaim(current.run) !== undefined && standalone) requireLifecycleApplied(input.lifecycle.transition({ commandId: randomUUID(), runId: current.run.envelope.runId,
              expectedVersion: current.run.version, lifecycle: { state: 'terminal', outcome: 'cancelled', endedAt: input.clock.now().toISOString(),
                errorSummary: `RUN_LOGOUT_CANCELLED: ${ERROR_CATALOG.RUN_LOGOUT_CANCELLED.text}` } }));
            else if (current.run.pause === undefined) requireLifecycleApplied(input.lifecycle.pause({ commandId: randomUUID(), runId: current.run.envelope.runId, expectedVersion: current.run.version }));
          } catch (error) { failures.push(error); }
        }
      } catch (error) { failures.push(error); }
      // Paused claims settle at their worker's next step boundary before it exits; stopAll owns every wait, as on shutdown.
      try {
        pending.push('state' in input.supervisor
          ? (busy(false) ? Promise.reject(new Error('profile-resource-closure-unproved')) : Promise.resolve())
          : input.supervisor.stopAll('logout').then(requireStoppedPool));
      } catch (error) { failures.push(error); }
      const completion = Promise.allSettled(pending).then(results => {
        const errors: unknown[] = [...failures];
        for (const result of results) if (result.status === 'rejected') { const reason: unknown = result.reason; errors.push(reason); }
        if (errors.length) throw new AggregateError(errors, 'profile-resource-drain-unproved');
      });
      drain = { state: "pending", completion };
      void completion.then(() => { drain = { state: "complete" }; }, error => { drain = { state: "failed", error }; });
    },
    awaitCancellation(): Promise<void> {
      if (drain === undefined) throw new Error("profile-cancellation-unrequested");
      if (drain.state === "failed") throw drain.error;
      return drain.state === "pending" ? drain.completion : Promise.resolve();
    },
  });
}

export function captureSelectedProfileStorage(machineAdmission: RuntimeAdmission) {
  const machine = requireRuntimeAdmission(machineAdmission);
  const selection = machine.readProfileRegistry();
  const profileId = selection.activeProfileId, epoch = selection.sessionGeneration;
  if (profileId === null) throw new Error("profile-session-stale");
  const authorityPath = join(machine.stateRoot, "profiles", profileId, "state.db");
  const assertCurrent = (): void => {
    machine.assertStateRoot(authorityPath);
    const current = machine.readProfileRegistry();
    if (current.activeProfileId !== profileId || current.sessionGeneration !== epoch
      || !current.profiles.some(row => row.profileId === profileId && row.lifecycle === "ready" && row.credentialState === "saved")) {
      throw new Error("profile-session-stale");
    }
  };
  assertCurrent();
  return Object.freeze({ profileId, epoch, authorityPath, assertCurrent });
}

export function composeSelectedProfileStorage(input: Readonly<{
  machineAdmission: RuntimeAdmission;
  admission: RuntimeAdmission;
  credentials: CredentialStore;
  hostFacts: HostConfigFacts;
  clock: Clock;
  assertOrdinaryOwner?: () => void;
  deferSlowOperations?: boolean;
}>) {
  const admission = requireRuntimeAdmission(input.admission);
  const machine = requireRuntimeAdmission(input.machineAdmission);
  admission.assertProfileRuntime();
  const binding = admission.profileBinding;
  const selected = captureSelectedProfileStorage(machine);
  if (selected.profileId !== binding.profileId || selected.authorityPath !== join(admission.stateRoot, "state.db")) throw new Error("profile-account-owner-mismatch");
  const assertCurrent = (): void => {
    input.assertOrdinaryOwner?.();
    admission.assertProfileRuntime();
    selected.assertCurrent();
  };
  assertCurrent();
  const stateRoot = admission.stateRoot;
  const resolveSettings = (settings: unknown) => {
    assertCurrent();
    const resolved = resolveConfigWithProvenance(settings, input.hostFacts, input.clock, { stateRoot, artifactRoot: admission.artifactRoot });
    assertProfileBrowserRoot(admission, resolved.config.paths.browserProfileRoot);
    return resolved;
  };
  const slowOperations = createSlowOperationEvents("http", input.clock);
  const database = AuthorityDatabase.open(admission, {
    path: join(stateRoot, "state.db"), busyTimeoutMs: 5000, migrationOwner: "selected-profile-runtime",
  }, input.clock, undefined, undefined, undefined, input.credentials, slowOperations.hook);
  if (input.deferSlowOperations !== true) attachStorageSlowOperations(slowOperations, database, input.clock, stateRoot);
  const sessionBackups = createSessionBackups({ admission, database, clock: input.clock, directory: join(stateRoot, "backups", "authority") });
  try {
    database.withAuthorityTransaction(repositories => {
      assertCurrent();
      const saved = readBootSettings(repositories);
      if (repositories.runtimeConfig.get() !== undefined) return;
      const resolved = resolveSettings(saved.settings);
      const now = input.clock.now().toISOString(), configSnapshotId = randomUUID();
      const snapshot = { configSnapshotId, revision: saved.revision, fingerprint: resolved.fingerprint, capturedAt: now,
        capturedBy: LOCAL_OPERATOR_ACTOR_ID, config: resolved.config, preferences: resolved.preferences, preferencesFingerprint: resolved.preferencesFingerprint, provenance: resolved.provenance };
      repositories.runtimeConfig.initialize(snapshot);
    });
    assertProfileBrowserRoot(admission, database.withAuthorityReadSnapshot(() => activeSettingsConfig(database.authority)).paths.browserProfileRoot);
    const account = createChatGptAccountService({ admission, stateRoot, clock: input.clock });
    const reader = composeProfileSettings({ database, hostFacts: input.hostFacts, clock: input.clock,
      runtimeStoragePair: { stateRoot, artifactRoot: admission.artifactRoot }, active: activeSettingsRuntimeIdentity });
    const settings = Object.freeze({ read: () => {
      assertCurrent();
      const value = reader.read();
      assertCurrent();
      return value;
    } });
    const protectedSecrets = createCredentialSecretSource({ read: () => { assertCurrent(); return input.credentials.read(); } }, () => { const identity = readAdmittedProfileIdentity(machine, admission); assertCurrent(); return identity; });
    const accountAuthority = Object.freeze({
      readAuthority: async (expectedAdmission: RuntimeAdmission = admission) => {
        if (expectedAdmission !== admission) throw new Error("profile-account-owner-mismatch");
        assertCurrent();
        const captured = await account.readAuthority(admission);
        assertCurrent();
        return captured;
      },
      revalidateAuthority: (captured: Parameters<typeof account.revalidateAuthority>[0], expectedAdmission: RuntimeAdmission = admission) => {
        if (expectedAdmission !== admission) throw new Error("profile-account-owner-mismatch");
        assertCurrent();
        return account.revalidateAuthority(captured, admission);
      },
    });
    return Object.freeze({ admission, profileEpoch: selected.epoch, credentials: input.credentials, database, account, accountAuthority, settings, protectedSecrets, assertCurrent, resolveSettings, sessionBackups,
      attachSlowOperations: slowOperations.attach });
  } catch (error) {
    sessionBackups.requestCancellation();
    try { database.close(); }
    catch (closeError) { throw new RuntimeCustodyUncertainError([error, closeError]); }
    throw error;
  }
}

const pendingLogoutServices = Object.freeze({ browserClosure: profileBrowserClosure, recover: reconcileStoppedLogout });

export function composeProfileRuntime(input: Readonly<{
  admission: RuntimeAdmission; hostFacts: HostConfigFacts; clock: Clock;
  credentialHooks?: CredentialStoreHooks;
  onboardingDuo?: ProfileOnboardingDuoProvider;
}>) {
  const machine = requireRuntimeAdmission(input.admission);
  type Context = ReturnType<typeof composeSelectedProfileStorage>;
  type Preparation = { state: "pending"; completion: Promise<void> } | { state: "ready" } | { state: "failed"; error: unknown };
  type LogoutDrain = { epoch: number } & ({ state: "pending"; completion: Promise<void> }
    | { state: "ready"; commandId: string; custody: ReturnType<AuthorityDatabase["readProfileResourceCustody"]> }
    | { state: "busy"; commandId: string }
    | { state: "failed"; error: unknown });
  type Supervisor = ProfileWorkerPool;
  type Supervision = { state: "not-constructed" } | { state: "constructing" } | { state: "bound"; owner: Supervisor };
  type LogoutClosure = { epoch: number; source: ReturnType<AuthorityDatabase["capturePendingLogoutSource"]>;
    custody: ReturnType<AuthorityDatabase["readProfileResourceCustody"]>;
    operationId?: string; busy?: ProfileBusyCounts | false; stopped?: Awaited<ReturnType<AuthorityDatabase["settlePendingLogout"]>> };
  type Owned = { commandActivities?: Set<ProfileCommandActivity>; logoutDrain?: LogoutDrain; logout?: LogoutClosure; supervision: Supervision; admission: RuntimeAdmission; credentials: CredentialStore; context?: Context; activity?: ReturnType<typeof composeProfileActivity>;
    inventory?: ReturnType<typeof composeProfileClosureInventory>; preparation?: Preparation; state: "open" | "closing" | "closed" };
  const completedLogouts = new Map<string, Readonly<{ profileId: string; epoch: number }>>();
  type ColdLogout = { operationId: string; completion: Promise<void>; state: "pending" | "ready" | "failed"; busy?: ProfileBusyCounts | false; error?: unknown };
  const coldLogouts = new Map<string, ColdLogout>();
  const resources = new Map<string, { ordinary?: Owned; settlement?: Pick<Owned, "admission" | "credentials"> }>();
  const createActivity = (entry: Owned, context: Context) => {
    if (entry.supervision.state === "constructing") throw new RuntimeCustodyUncertainError([new Error("profile-supervisor-construction-unproved")]);
    return composeProfileActivity({ commandActivities: entry.commandActivities ??= new Set(), admission: entry.admission, database: context.database,
      clock: input.clock, supervisor: entry.supervision.state === "bound" ? entry.supervision.owner : entry.supervision,
      lifecycle: new RunRecordService({ database: context.database, clock: input.clock, ids: { uuid: randomUUID }, publishQueued: () => { throw new Error("profile custody cannot enqueue runs"); } }) });
  };
  const busyCounts = (profileId: string): ProfileBusyCounts | undefined => {
    const entry = resources.get(profileId)?.ordinary;
    if (entry?.logout !== undefined) return entry.logout.busy || undefined;
    const cold = coldLogouts.get(profileId);
    if (cold !== undefined) return cold.busy || undefined;
    if (entry?.context !== undefined && entry.state !== "closed" && entry.supervision.state !== "constructing") {
      return (entry.activity ?? createActivity(entry, entry.context)).busyCounts(profileId);
    }
    return undefined;
  };
  const contextFor = (expected?: RuntimeAdmission): Context => {
    const selected = captureSelectedProfileStorage(machine), entry = resources.get(selected.profileId)?.ordinary;
    if (entry === undefined || expected !== undefined && expected !== entry.admission) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
    if (entry.state !== "open" || entry.preparation !== undefined || session.duoReenrolCommitHeld(selected.profileId)) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
    if (entry.context === undefined) {
      const created = composeSelectedProfileStorage({ machineAdmission: machine, admission: entry.admission, credentials: entry.credentials,
        hostFacts: input.hostFacts, clock: input.clock, deferSlowOperations: true, assertOrdinaryOwner: () => {
          if (entry.state !== "open" || session.duoReenrolCommitHeld(selected.profileId)) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
        } });
      entry.context = created;
      (entry.commandActivities ??= new Set()).add({ hasUnquiescedWork: () => created.sessionBackups.hasUnquiescedWork(),
        requestCancellation: () => { created.sessionBackups.requestCancellation(); }, awaitCancellation: () => created.sessionBackups.awaitCancellation() });
    }
    return entry.context;
  };
  const initializeOwners = (profileId: string, expected: RuntimeAdmission): Owned => {
    const context = contextFor(expected), entry = resources.get(profileId)?.ordinary;
    if (entry === undefined) throw new Error("profile-authority-unavailable");
    entry.activity ??= createActivity(entry, context);
    entry.inventory ??= composeProfileClosureInventory({ admission: entry.admission, database: context.database, hostFacts: input.hostFacts, clock: input.clock });
    return entry;
  };
  const pendingLogout = (profileId: string, entry: Owned): LogoutOperation => {
    try {
    if (entry.logout === undefined) throw new Error("profile-logout-source-unprepared");
    const directory = join(machine.stateRoot, "machine", "operations");
    const operations = readdirSync(directory).filter(name => name.endsWith(".json")).flatMap(name => {
      const file = readPrivateFile(join(directory, name), { label: "lock", maxBytes: 1_048_576 });
      if (file === undefined) throw new Error("profile-logout-operation-missing");
      const parsed = LogoutOperationSchema.safeParse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
      return parsed.success && parsed.data.profileId === profileId && parsed.data.phase !== "complete" ? [parsed.data] : [];
    });
    const operation = operations[0];
    if (operations.length !== 1 || operation === undefined || operation.sessionGeneration !== entry.logout.epoch
      || canonicalJsonStringify(operation.source) !== canonicalJsonStringify(entry.logout.source)
      || entry.logout.operationId !== undefined && entry.logout.operationId !== operation.operationId) throw new Error("profile-logout-operation-source-changed");
    entry.logout.operationId = operation.operationId;
    return operation;
    } catch (error) {
      if (hasUnprovedSourceClosure(error)) { machine.retainSourceClosure(error); entry.admission.retainSourceClosure(error); }
      throw error;
    }
  };
  let closePurpose: "logout" | "shutdown" = "logout";
  const prepareClosure = (profileId: string): void => {
    const entry = resources.get(profileId)?.ordinary;
    if (entry?.activity === undefined || entry.context === undefined || entry.inventory === undefined) throw new Error("profile-resource-custody-unavailable");
    if (entry.preparation !== undefined) return;
    if (entry.logout === undefined) {
      if (closePurpose === "shutdown") entry.activity.requestShutdown(profileId);
      else entry.activity.requestCancellation(profileId);
    }
    const completion = (async () => {
      await entry.activity!.awaitCancellation();
      if (entry.logout !== undefined) {
        const lifetime = machine.lifetime;
        if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("profile-logout-controller-required");
        await lifetime.awaitOwnedChildrenClosed();
        if (entry.logoutDrain?.state !== "ready") throw new Error("profile-logout-drain-unproved");
        const operation = pendingLogout(profileId, entry);
        const stopped = await entry.context!.database.settlePendingLogout(machine, operation, pendingLogoutServices);
        entry.logout.stopped = stopped;
        entry.logout.busy = activeCustodyCounts(profileResourceCustodyHolds(stopped.facts)) ?? false;
        if (!entry.logout.busy) {
          await stopped.complete();
          completedLogouts.set(operation.operationId, { profileId, epoch: operation.sessionGeneration + 1 });
        }
        stopped.dispose(); delete entry.logout.stopped;
        entry.state = "closed";
      } else {
        if (entry.activity!.hasUnquiescedWork(profileId)) { delete entry.preparation; return; }
        await entry.context!.account.close();
        if (closePurpose === "shutdown") await entry.inventory!.prepareShutdown();
        else await entry.inventory!.prepare();
      }
      entry.preparation = { state: "ready" };
    })();
    entry.preparation = { state: "pending", completion };
    void completion.catch(error => {
      if (hasUnprovedSourceClosure(error)) { machine.retainSourceClosure(error); entry.admission.retainSourceClosure(error); }
      entry.preparation = { state: "failed", error };
    });
  };
  const prepareColdLogout = (inputOperation: LogoutOperation): void => {
    if (resources.get(inputOperation.profileId)?.ordinary?.logout !== undefined) return;
    if (resources.has(inputOperation.profileId)) throw new Error("profile-logout-cold-owner-already-constructed");
    const existing = coldLogouts.get(inputOperation.profileId);
    if (existing !== undefined) {
      if (existing.operationId !== inputOperation.operationId) throw new Error("profile-logout-cold-operation-changed");
      if (existing.state === "failed") {
        if (!hasUnprovedSourceClosure(existing.error)) coldLogouts.delete(inputOperation.profileId);
        throw existing.error;
      }
      return;
    }
    machine.assertColdPendingLogout(inputOperation);
    const job: ColdLogout = {
      operationId: inputOperation.operationId, state: "pending", completion: Promise.resolve(),
    };
    coldLogouts.set(inputOperation.profileId, job);
    job.completion = (async () => {
      await Promise.resolve();
      const file = readPrivateFile(join(machine.stateRoot, "machine", "operations", `${inputOperation.operationId}.json`), { label: "lock", maxBytes: 1_048_576 });
      if (file === undefined) throw new Error("profile-logout-cold-operation-missing");
      const operation = LogoutOperationSchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
      machine.assertColdPendingLogout(operation);
      const stopped = await AuthorityDatabase.resumePendingLogout(machine, operation, pendingLogoutServices, input.clock);
      job.busy = activeCustodyCounts(profileResourceCustodyHolds(stopped.facts)) ?? false;
      if (!job.busy) {
        await stopped.complete();
      }
      stopped.dispose();
      if (!job.busy) completedLogouts.set(operation.operationId, { profileId: operation.profileId, epoch: operation.sessionGeneration + 1 });
      job.state = "ready";
    })();
    void job.completion.catch(error => {
      if (hasUnprovedSourceClosure(error)) machine.retainSourceClosure(error);
      job.state = "failed"; job.error = error;
    });
  };
  const session = createProfileSession({ machineRoot: machine.stateRoot, admission: machine, clock: input.clock,
    ...(input.onboardingDuo === undefined ? {} : { onboardingDuo: input.onboardingDuo }),
    idleFence: { withIdleProfile: (profileId, body) => {
      const entry = resources.get(profileId)?.ordinary;
      // A log out still draining this profile is a wait, not a lost session.
      if (entry?.logoutDrain?.state === "pending" || entry?.logoutDrain?.state === "busy") throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_BUSY", { busyCounts: busyCounts(profileId) });
      if (entry === undefined || entry.state !== "open" || entry.preparation !== undefined) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
      const owned = initializeOwners(profileId, entry.admission), context = owned.context, activity = owned.activity;
      if (context === undefined || activity === undefined) throw new RuntimeCustodyUncertainError([new Error("profile-resource-custody-unavailable")]);
      // The proof and body's hold share one write transaction, so no claim, enqueue or lease commits between them. The swap runs
      // after this commits, synchronously and under the hold, which every session, context and guarded transaction refuses.
      try {
        return context.database.withAuthorityTransaction(() => {
          activity.assertDuoSwitchIdle(profileId);
          return body();
        });
      } catch (error) {
        // A held writer lock refuses before the proof runs, so nothing changed and the switch can retry.
        if (error instanceof AuthorityWriterBusyError) throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_BUSY");
        throw error;
      }
    } },
    credentialsFor: (admission, purpose) => {
      const profileId = admission.profileBinding.profileId, entry = resources.get(profileId) ?? {};
      const current = entry[purpose];
      if (current?.admission === admission) { assertCredentialStoreOwner(current.credentials, admission); return current.credentials; }
      if (purpose === "ordinary" && entry.ordinary?.context !== undefined && entry.ordinary.state !== "closed") throw new Error("profile-resource-custody-unavailable");
      const credentials = createCredentialStore({ admission, stateRoot: admission.stateRoot, hooks: input.credentialHooks });
      assertCredentialStoreOwner(credentials, admission);
      if (purpose === "ordinary") entry.ordinary = { admission, credentials, supervision: { state: "not-constructed" }, state: "open" };
      else entry.settlement = { admission, credentials };
      resources.set(profileId, entry);
      return credentials;
    },
    prepareLogoutContinuation: prepareColdLogout,
    completedLogout: operationId => completedLogouts.get(operationId),
    settings: { read: () => contextFor().settings.read() },
    account: { readAuthority: admission => contextFor(admission).accountAuthority.readAuthority(admission),
      revalidateAuthority: (capture, admission) => contextFor(admission).accountAuthority.revalidateAuthority(capture, admission) },
    sessionChange: profileId => {
      const held = startupStandings.get(machine.lifetime)?.get(profileId);
      if (held?.standing === "held") throw new ProfileSessionRefusedError(held.code, { cause: held.cause });
      const entry = resources.get(profileId)?.ordinary;
      return entry?.context !== undefined && entry.state !== "closed"
        ? { state: "refused", code: "PROFILE_TRANSITION_BLOCKED", message: ERROR_CATALOG.PROFILE_TRANSITION_BLOCKED.text, busyCounts: busyCounts(profileId) }
        : { state: "closed" };
    },
    prepareLogout: (profileId, admission) => {
      const entry = resources.get(profileId)?.ordinary, drain = entry?.logoutDrain;
      if (entry === undefined || entry.admission !== admission || entry.context === undefined || drain?.state !== "ready"
        || machine.readProfileRegistry().sessionGeneration !== drain.epoch) {
        throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED", { busyCounts: busyCounts(profileId) });
      }
      if (canonicalJsonStringify(entry.context.database.readProfileResourceCustody()) !== canonicalJsonStringify(drain.custody)) {
        // Custody changed after the idle proof: the admission hold stays and the next log out proves idle again.
        entry.logoutDrain = { state: "busy", epoch: drain.epoch, commandId: drain.commandId }; entry.state = "open";
        throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED", { busyCounts: busyCounts(profileId) });
      }
      admission.assertProfileRuntime();
      const heldAdmission = entry.context.database.authority.runs.admission();
      if (heldAdmission.state !== "draining" || heldAdmission.commandId !== drain.commandId) throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED");
      const source = entry.context.database.capturePendingLogoutSource();
      entry.logout = { epoch: drain.epoch, source, custody: drain.custody };
      return { source, intentFailed(error: unknown): never {
        const failure = new RuntimeCustodyUncertainError([error]);
        entry.preparation = { state: "failed", error: failure };
        throw failure;
      } };
    },
    activity: {
      busyCounts,
      hasUnquiescedWork: profileId => {
        const resource = resources.get(profileId), entry = resource?.ordinary;
        if (entry === undefined) {
          const cold = coldLogouts.get(profileId);
          if (cold === undefined) throw new Error("profile-resource-custody-unavailable");
          if (cold.state === "failed") throw cold.error;
          return cold.state !== "ready" || cold.busy !== false;
        }
        if (entry.activity === undefined) throw new Error("profile-resource-custody-unavailable");
        if (entry.preparation?.state === "failed") throw entry.preparation.error;
        if (entry.logout !== undefined) return entry.preparation?.state !== "ready" || entry.logout.busy !== false;
        return entry.activity.hasUnquiescedWork(profileId) || entry.preparation?.state !== "ready";
      },
      requestCancellation: profileId => {
        const entry = resources.get(profileId)?.ordinary;
        if (entry?.activity === undefined) {
          if (coldLogouts.has(profileId)) return;
          throw new Error("profile-resource-custody-unavailable");
        }
        if (entry.state === "open") entry.state = "closing";
        entry.activity.requestCancellation(profileId);
      },
    },
    closeStorage: (profileId, admission) => {
      const resource = resources.get(profileId), settlement = resource?.settlement;
      if (settlement?.admission === admission) {
        return;
      }
      const entry = resource?.ordinary;
      if (entry === undefined || entry.admission !== admission) {
        if (entry?.context !== undefined && entry.state !== "closed") throw new RuntimeCustodyUncertainError([new Error("profile-resource-owner-mismatch")]);
        return;
      }
      if (entry.context !== undefined && entry.state !== "closed") {
        if (entry.preparation?.state === "failed") throw new RuntimeCustodyUncertainError([entry.preparation.error]);
        if (entry.preparation?.state !== "ready") throw new RuntimeCustodyUncertainError([new Error("profile-account-closure-unproved")]);
        try { entry.context.database.close(); }
        catch (error) { throw new RuntimeCustodyUncertainError([error]); }
        entry.state = "closed";
      }
    },
  });
  const assertCurrent = (token: string): void => withOperationProof(() => {
    const available = session.prepareCurrentStorage(token);
    if (available.state !== "available") throw new ProfileSessionRefusedError(available.code);
    const entry = resources.get(available.profileId)?.ordinary;
    if (entry === undefined || entry.state !== "open" || entry.preparation !== undefined) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
    entry.admission.assertProfileRuntime();
    const selected = captureSelectedProfileStorage(machine);
    if (selected.profileId !== available.profileId || selected.epoch !== available.epoch) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
  });
  const beginClose = (purpose: "logout" | "shutdown" = "logout"): void => {
    closePurpose = purpose;
    let initializationFailure: { error: unknown } | undefined;
    for (const [profileId, entry] of resources) {
      const ordinary = entry.ordinary;
      if (ordinary?.context === undefined || ordinary.state !== "open") continue;
      try { if (ordinary.activity === undefined || ordinary.inventory === undefined) initializeOwners(profileId, ordinary.admission); }
      catch (error) { initializationFailure = { error }; break; }
    }
    for (const { ordinary } of resources.values()) {
      if (ordinary === undefined || ordinary.state === "closed") continue;
      ordinary.state = "closing";
      // A slow custody read must not advance the generation it just observed.
      if (purpose === "shutdown") ordinary.context?.attachSlowOperations({ emit: event => appendLocalDebug({
        stateRoot: ordinary.admission.stateRoot, build: buildVersion(), now: input.clock.now(), event: { ...event, category: "boot", pinned: false },
      }) });
    }
    if (initializationFailure !== undefined) throw new RuntimeCustodyUncertainError([initializationFailure.error]);
    try {
      for (const [profileId, entry] of resources) {
        const ordinary = entry.ordinary;
        if (ordinary?.context === undefined || ordinary.state === "closed") continue;
        if (ordinary.activity === undefined) throw new Error("profile-resource-custody-unavailable");
        if (purpose === "shutdown" && ordinary.logout === undefined) ordinary.activity.requestShutdown(profileId);
        else ordinary.activity.requestCancellation(profileId);
      }
    } catch (error) { throw new RuntimeCustodyUncertainError([error]); }
  };
  /** Proves the held drain idle, or records it busy with its admission hold kept and refuses with its counts. */
  const settleLogoutDrain = (entry: Owned, profileId: string, epoch: number, commandId: string): void => {
    entry.admission.assertProfileRuntime();
    const current = machine.readProfileRegistry();
    if (current.sessionGeneration !== epoch || current.activeProfileId !== profileId) throw new Error("profile-logout-drain-owner-changed");
    const heldAdmission = entry.context!.database.authority.runs.admission();
    if (heldAdmission.state !== "draining" || heldAdmission.commandId !== commandId) throw new Error("profile-logout-admission-changed");
    const counts = entry.activity!.busyCounts(profileId);
    if (counts !== undefined) {
      // The session stays usable while its admission hold keeps new work out; the next log out proves idle again.
      entry.logoutDrain = { state: "busy", epoch, commandId }; entry.state = "open";
      throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED", { busyCounts: counts });
    }
    entry.logoutDrain = { state: "ready", epoch, commandId, custody: entry.context!.database.readProfileResourceCustody() }; entry.state = "closing";
  };
  return Object.freeze({ session, beginClose, busyCounts,
    /** A log out whose drain found counted work: its admission hold is kept and the session is not revoked. */
    logoutHeld: (profileId: string): boolean => resources.get(profileId)?.ordinary?.logoutDrain?.state === "busy",
    async drainForLogout(token: string): Promise<void> {
      const available = session.prepareCurrentStorage(token);
      if (available.state !== "available") throw new ProfileSessionRefusedError(available.code);
      const selected = captureSelectedProfileStorage(machine);
      const profileId = selected.profileId, held = resources.get(profileId)?.ordinary;
      if (held === undefined) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
      if (held.logoutDrain !== undefined) {
        if (held.logoutDrain.epoch !== selected.epoch) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
        if (held.logoutDrain.state === "failed") throw held.logoutDrain.error;
        if (held.logoutDrain.state === "pending") await held.logoutDrain.completion;
        // A busy drain keeps its admission hold; only the idle proof runs again.
        if (held.logoutDrain.state === "busy") settleLogoutDrain(initializeOwners(profileId, held.admission), profileId, selected.epoch, held.logoutDrain.commandId);
        return;
      }
      assertCurrent(token);
      const entry = initializeOwners(profileId, held.admission), epoch = selected.epoch;
      entry.state = "closing";
      let admissionHeld = false;
      const completion = (async () => {
        const commandId = randomUUID();
        entry.context!.database.withAuthorityTransaction(repositories => {
          const runtime = repositories.runtimeConfig.get();
          if (runtime === undefined) throw new Error("application-runtime-unavailable");
          repositories.runs.holdAdmission({ commandId, runtimeGeneration: runtime.generation, reason: "logout" });
        });
        admissionHeld = true;
        entry.activity!.requestCancellation(profileId);
        await entry.activity!.awaitCancellation();
        const lifetime = machine.lifetime;
        if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("profile-logout-controller-required");
        await lifetime.awaitOwnedChildrenClosed();
        await entry.context!.account.signOut();
        await entry.context!.account.close();
        settleLogoutDrain(entry, profileId, epoch, commandId);
      })().catch((error: unknown) => {
        if (entry.logoutDrain?.state === "busy") throw error;
        if (!admissionHeld && error instanceof AuthorityWriterBusyError) {
          // A held writer lock refuses before the hold is written, so nothing changed and the log out can retry.
          delete entry.logoutDrain; entry.state = "open";
          throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED");
        }
        if (hasUnprovedSourceClosure(error)) { machine.retainSourceClosure(error); entry.admission.retainSourceClosure(error); }
        const failure = error instanceof RuntimeCustodyUncertainError ? error : new RuntimeCustodyUncertainError([error]);
        entry.logoutDrain = { state: "failed", epoch, error: failure };
        throw failure;
      });
      entry.logoutDrain = { state: "pending", epoch, completion };
      await completion;
    },
    assertMachineOwner(admission: RuntimeAdmission): void { if (admission !== machine) throw new Error("profile-machine-owner-mismatch"); machine.assertLive(); },
    assertCurrent,
    selectedContext(token: string): Context { assertCurrent(token); return contextFor(); },
    registerCommandActivity(token: string, activity: ProfileCommandActivity): void {
      assertCurrent(token);
      const entry = resources.get(contextFor().admission.profileBinding.profileId)?.ordinary;
      if (entry === undefined || entry.preparation !== undefined) throw new Error('profile-command-activity-unavailable');
      const activities = entry.commandActivities ??= new Set();
      if (activities.has(activity)) throw new Error('profile-command-activity-already-registered');
      activities.add(activity);
    },
    beginSupervisorConstruction(token: string): void {
      assertCurrent(token);
      const entry = resources.get(contextFor().admission.profileBinding.profileId)?.ordinary;
      if (entry === undefined || entry.supervision.state !== "not-constructed" || entry.activity !== undefined) throw new Error("profile-supervisor-owner-mismatch");
      entry.supervision = { state: "constructing" };
    },
    bindSupervisor(token: string, supervisor: Supervisor): void {
      assertCurrent(token);
      const entry = resources.get(contextFor().admission.profileBinding.profileId)?.ordinary;
      if (entry === undefined || entry.supervision.state !== "constructing" || entry.activity !== undefined) throw new Error("profile-supervisor-owner-mismatch");
      entry.supervision = { state: "bound", owner: supervisor };
    },
    /** §6 settlement for one observed exit; during a logout the logout's own settlement covers the runs and leases. */
    workerExited(owner: RuntimeAdmission, member: WorkerPoolMember): void {
      const profileId = owner.profileBinding.profileId, entry = resources.get(profileId)?.ordinary;
      if (entry === undefined || entry.admission !== owner || entry.context === undefined || entry.supervision.state !== "bound") throw new Error("profile-exit-owner-mismatch");
      try { owner.assertProfileRuntime(); }
      catch (error) {
        if (hasUnprovedSourceClosure(error)) { owner.retainSourceClosure(error); machine.retainSourceClosure(error); throw error; }
        if (entry.logout === undefined) throw error;
        pendingLogout(profileId, entry);
        return;
      }
      const lifetime = machine.lifetime;
      if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("profile-exit-controller-required");
      reconcileExitedWorker({ machine, admission: owner, database: entry.context.database,
        lifecycle: new RunRecordService({ database: entry.context.database, clock: input.clock, ids: { uuid: randomUUID }, publishQueued: () => { throw new Error("profile custody cannot enqueue runs"); } }),
        clock: input.clock, workerId: member.workerId, lock: lifetime });
    },
    async awaitClosurePreparation(profileId: string): Promise<void> {
      const cold = coldLogouts.get(profileId);
      if (cold !== undefined) {
        await cold.completion;
        if (cold.state !== "ready") {
          if (cold.error instanceof Error) throw cold.error;
          throw new Error("profile-logout-cold-closure-unproved", { cause: cold.error });
        }
        return;
      }
      const resource = resources.get(profileId), entry = resource?.ordinary;
      if (entry?.context !== undefined && entry.state !== "closed") prepareClosure(profileId);
      if (entry?.preparation?.state === "pending") await entry.preparation.completion;
      if (entry?.preparation?.state === "failed") throw entry.preparation.error;
      if (entry?.preparation?.state !== "ready") {
        const activity = entry?.activity;
        if (activity !== undefined) logDrainRefusal(machine.stateRoot, () => activity.busyReason(profileId), input.clock);
        throw new Error("profile-work-drain-unproved");
      }
    },
    async close(purpose: "logout" | "shutdown" = closePurpose): Promise<void> {
      beginClose(purpose);
      for (const cold of coldLogouts.values()) {
        try { await cold.completion; }
        catch (error) { if (hasUnprovedSourceClosure(error)) throw error; }
      }
      try { await session.closeOnboarding(); }
      catch (error) { throw new RuntimeCustodyUncertainError([error]); }
      for (const [profileId, entry] of resources) {
        const ordinary = entry.ordinary;
        if (ordinary?.context === undefined || ordinary.state === "closed") continue;
        prepareClosure(profileId);
        if (ordinary.preparation?.state === "pending") {
          try { await ordinary.preparation.completion; }
          catch (error) { throw new RuntimeCustodyUncertainError([error]); }
        }
        if (ordinary.preparation?.state === "failed") throw new RuntimeCustodyUncertainError([ordinary.preparation.error]);
        if (ordinary.preparation?.state !== "ready") throw new RuntimeCustodyUncertainError([new Error("profile-resource-closure-unproved")]);
        try { ordinary.context.database.close(); ordinary.state = "closed"; }
        catch (error) { throw new RuntimeCustodyUncertainError([error]); }
      }
      try {
        session.close();
      } catch (error) { throw new RuntimeCustodyUncertainError([error]); }
    },
  });
}

const STORAGE_USAGE = [
  "usage: storage doctor [--json]",
  "       storage upgrade [--plan] [--machine-control] [--timeline-from <verified-copy-directory>] [--json]",
  "       storage cancel-queued-runs --plan [--json]",
  "       storage cancel-queued-runs --capture <digest> --apply [--json]",
  "       storage repair-span-root --run <run-id> [--person <profile-id>] [--json]",
  "  doctor   read-only authority + span reconciliation + backup report (ref dashboard-surfaces); exit 0 only when",
  "           authority, recovery inspection, credentials and span reconciliation are healthy; backup is reported, not gated",
  "  backup   write ONE verified authority backup + manifest under the state root's backups/authority;",
  "           this command is the only backup writer — the dashboard runs no cadence",
  "           rebuilding projections against the staged copy first; the runtime must be",
  "           stopped and the manifest is never chosen for you",
  "  repair-span-root  append one marked SQLite run.queued root reconstructed from exact",
  "           run/session/start-plan authority; existing span bytes stay unchanged and",
  "           the runtime must be stopped; on an installation the repair runs in the store",
  "           of the signed-in person, which must hold the run, and --person must name them",
].join("\n");

function formatAge(ageMs: number): string {
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 60) return `${String(minutes)}m`;
  return `${String(Math.floor(minutes / 60))}h${String(minutes % 60)}m`;
}

function formatReport(report: StorageDoctorReport): string {
  const lines: string[] = [];
  lines.push(`authority storage doctor — ${report.mode} — checked ${report.checkedAt}`);
  if (report.authority.state === "healthy") {
    const { schemaVersion, authorityGeneration, pageCount } = report.authority.inspection;
    lines.push(
      `authority: healthy (schema v${String(schemaVersion)}, generation ${String(authorityGeneration)}, `
      + `${String(pageCount)} pages, quick_check ok)`,
    );
  } else {
    lines.push(`authority: DEGRADED — ${report.authority.cause.code}: ${report.authority.cause.summary}`);
  }
  lines.push(report.recovery.state === "clear" ? "recovery: clear (no interruption markers; not runtime admission)"
    : `recovery: ${report.recovery.state.toUpperCase()}${report.recovery.state === "unavailable" ? ` — ${report.recovery.cause.summary}` : " — preserve evidence and settle the exact interrupted operation"}`);
  if (report.recovery.state !== "clear") for (const finding of report.recovery.findings) {
    lines.push(`  ${finding.marker}: ${finding.state}`);
  }
  lines.push(report.protectedSettings.state === "available"
    ? `protected settings: ${report.protectedSettings.entries.map(({ name, present }) => `${name}=${present ? "present" : "absent"}`).join(" · ")}`
    : `protected settings: unavailable — ${report.protectedSettings.cause.summary}`);
  lines.push(report.authorityUpgrades.state === "available"
    ? `authority upgrades: ${report.authorityUpgrades.phases.map(({ phase, fromSchemaVersion, toSchemaVersion }) => `${phase} v${String(fromSchemaVersion)} → v${String(toSchemaVersion)}`).join(" · ")}`
    : `authority upgrades: ${report.authorityUpgrades.state}`);
  if (report.counts.state === "available") {
    const values = report.counts.values;
    lines.push(
      `pending: commands ${String(values.pendingCommands)} · write intents ${String(values.unresolvedWriteIntents)} `
      + `· provider reservations ${String(values.providerReservations)} `
      + `· artifact outbox ${String(values.artifactOutbox)}`,
    );
  } else {
    lines.push(`pending: unavailable — ${report.counts.cause.code}: ${report.counts.cause.summary}`);
  }
  if (report.spanAuthority.state === "reconciled") {
    lines.push(
      `span authority: reconciled (${String(report.spanAuthority.streamRunCount)} stream runs; `
      + `${String(report.spanAuthority.deleted.length)} deleted)`,
    );
  } else if (report.spanAuthority.state === "degraded") {
    const problemSummary = report.spanAuthority.problems.map((problem) => {
      switch (problem.state) {
        case "missing": return `${problem.runId} missing authority${problem.possibleExternalWrite === true ? "; possibleExternalWrite=true" : ""}`;
        case "restore-loss": return `${problem.runId} newer preserved authority evidence${problem.possibleExternalWrite === true ? "; possibleExternalWrite=true" : ""}`;
        case "missing-span": return `${problem.runId} missing span root`;
        case "malformed": return `${problem.runId} malformed in ${problem.table}`;
        case "malformed-authority": return `${problem.recordKey} malformed in ${problem.source} authority`;
      }
    }).join(", ");
    lines.push(`span authority: DEGRADED — ${problemSummary}`);
  } else {
    lines.push(
      `span authority: unavailable — ${report.spanAuthority.cause.code}: ${report.spanAuthority.cause.summary}`,
    );
  }
  if (report.tombstoneOrdinals.state === "available") {
    for (const finding of report.tombstoneOrdinals.findings) {
      lines.push(`tombstone-ordinal-unknown: ${finding.runId} missing ${finding.missingFields.join(", ")}`);
    }
  } else {
    lines.push("tombstone ordinals: unavailable");
  }
  if (report.backup.state === "current") {
    const latest = report.backup.latest;
    const gap = latest.generationGap.state === "known"
      ? `generation gap ${String(latest.generationGap.value)}`
      : `generation gap unknown (${latest.generationGap.reason})`;
    lines.push(`backup: current — ${latest.backupFileName} (age ${formatAge(latest.ageMs)}, ${gap})`);
  } else {
    lines.push(`backup: ${report.backup.state.toUpperCase()} — ${report.backup.cause.code}: ${report.backup.cause.summary}`);
  }
  const reconciliation = summarizeSpanAuthorityReconciliation(report.spanAuthority);
  lines.push(`span/authority: ${reconciliation.state === "healthy" ? "healthy" : "DEGRADED"} — ${reconciliation.summary}`);
  if (report.spanAuthority.state !== "unavailable") {
    for (const deleted of report.spanAuthority.deleted) {
      lines.push(
        `  deleted: ${deleted.runId} — ${deleted.workflow} · trace ${deleted.traceId} `
        + `· ${deleted.origin} · ${deleted.deletedAt}`,
      );
    }
  }
  if (report.spanAuthority.state === "degraded") {
    for (const problem of report.spanAuthority.problems) {
      lines.push(`  ${problem.state}: ${"runId" in problem ? problem.runId : problem.recordKey}`);
    }
  }
  lines.push(`restore candidates (${String(report.restoreCandidates.length)}):`);
  for (const candidate of report.restoreCandidates) {
    if (candidate.state === "verified-compatible") {
      lines.push(
        `  verified bytes ${candidate.manifestFileName} — ${candidate.selection}; restore ${candidate.restoreEligibility.state}; created ${candidate.createdAt}, `
        + `generation ${String(candidate.authorityGeneration)}, age ${formatAge(candidate.ageMs)}`,
      );
    } else {
      lines.push(`  INVALID ${candidate.manifestFileName} — ${candidate.cause.code}: ${candidate.cause.summary}`);
    }
  }
  return lines.join("\n");
}

function formatSpanRootRepairReport(report: SpanRootRepairReport): string {
  return [
    `span root repair — ${report.state} ${report.repairedAt}`,
    `run: ${report.runId}`,
    `timeline event: ${report.eventId}`,
    `authority: generation ${String(report.sourceAuthorityGeneration)} · ${report.sourceAuthorityFingerprint}`,
    `prior ingestion cursor: ${String(report.priorCursor)}`,
  ].join("\n");
}

/** The whole `cause` chain, so a refusal names the condition and not just its wrapper. */
function messageChain(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  while (current instanceof Error) {
    parts.push(current.message);
    current = current.cause;
  }
  if (parts.length === 0) parts.push(String(error));
  return parts.join(" ← ");
}


function rebuildStagedProjections(
  stateRoot: string,
  appVersion: string,
  clock: Clock,
  admission: RuntimeAdmission,
): (stagedPath: string, restoreAdmission: OfflineMaintenanceOperation) => Promise<void> {
  const setHash = descriptorSetHash(DESCRIPTORS.map((descriptor) => descriptor.contractFingerprint));
  return async (stagedPath: string, restoreAdmission: OfflineMaintenanceOperation): Promise<void> => {
    const stagedAdmission = admission.stoppedRestoreProjection(stagedPath, restoreAdmission);
    let staged: AuthorityDatabase;
    try {
      const slowOperations = createSlowOperationEvents("http", clock);
      staged = AuthorityDatabase.openStoppedRestoreProjection(
        stagedAdmission,
        { path: stagedPath, busyTimeoutMs: 5000, migrationOwner: "rebuild-storage-restore" },
        clock,
        slowOperations.hook,
      );
      attachStorageSlowOperations(slowOperations, staged, clock, stateRoot);
    } catch (error) {
      stagedAdmission.release();
      throw error;
    }
    try {
      const projection = createRunQueueProjection({
        timeline: staged.authority.timelineEvents,
        reader: new RunRecordService({ database: staged, clock,
          ids: { uuid: () => { throw new Error("restore projector cannot mint ids"); } },
          publishQueued: () => { throw new Error("restore projector cannot publish runs"); },
        }),
        stateRoot,
        clock,
        appVersion,
        descriptorSetHash: setHash,
        ledger: createTransactionHistory(staged.authority),
        queueCapabilities: workflowQueueCapabilities,
        authority: {
          queueParents: envelopes => staged.authority.dependencies.parents(envelopes),
          listCheckpoints: (workflowId, itemId) => staged.authority.runCheckpoints.listByItem(workflowId, itemId),
          listGateResults: runId => staged.authority.gateResults.listByRun(runId),
          runStateFacts: staged.authority.runStateFacts,
          listWorkerPools: () => staged.authority.workerPools.list(),
          listRunBatches: () => staged.authority.runSessions.list(),
          getRunBatch: (id) => staged.authority.runSessions.get(id),
          getFailure: (failureId) => staged.authority.failures.get(failureId),
          writeInFlight: runId => staged.authority.writeIntents.listByRun(runId).some(intent => intent.status === "attempting"),
          delegationWait: runId => staged.authority.dependencies.waitState(runId),
          getReceipt: (runId) => staged.authority.evidenceReceipts.findByRun(runId),
          canonicalPerson: (runId) => staged.canonicalPerson(runId),
          latestCheckpoint: (workflowId, itemId, nodeId) =>
            staged.authority.runCheckpoints.latest(workflowId, itemId, nodeId),
        },
        descriptors: { resolve: (workflowId: string) => SERVER_REGISTRY[workflowId]?.descriptor },
      });
      projection.rebuildFromAuthority();
      const health = projection.health();
      if (health.state === "degraded") {
        // A failed projection rebuild refuses restore instead of serving empty surfaces.
        throw new Error(
          `projection rebuild over the staged restore is degraded: ${health.lastError ?? "unknown"}`,
        );
      }
    } finally {
      staged.close();
      stagedAdmission.release();
    }
  };
}

async function repairSpanRootCommand(
  isolation: RuntimeIsolation,
  rest: readonly string[],
  clock: Clock,
  _repoRoot: string,
  admission: RuntimeAdmission,
): Promise<StorageCommandOutcome> {
  const value = (flag: string): string | undefined => {
    const found = rest.includes(flag) ? rest[rest.indexOf(flag) + 1] : undefined;
    return found === undefined || found.startsWith("--") ? undefined : found;
  };
  const runId = value("--run"), person = value("--person"), json = rest.includes("--json");
  if (runId === undefined) {
    return {
      output: `storage repair-span-root requires one exact run id: --run <run-id>\n${STORAGE_USAGE}`,
      exitCode: 2,
    };
  }
  if (rest.includes("--person") && (person === undefined || !admission.isInstallation())) {
    return {
      output: `storage repair-span-root --person names one person of an installation: --person <profile-id>\n${STORAGE_USAGE}`,
      exitCode: 2,
    };
  }
  const refused = (error: unknown): StorageCommandOutcome => ({
    output: [
      `span root repair REFUSED — ${messageChain(error)}`,
      "rerun doctor before deciding the next action; an exact repeat reuses the retained marked event without another append",
    ].join("\n"),
    exitCode: 1,
  });
  // Each person keeps their own store under the machine root, so the machine admission repairs under the admission of the person who holds the run.
  let holder: string | undefined;
  if (admission.isInstallation()) {
    try { holder = findRunHolder(admission, runId, person); }
    catch (error) {
      if (hasUnprovedSourceClosure(error)) throw error;
      return refused(error);
    }
  }
  const operation = admission.acquireOfflineMaintenance();
  let owner: RuntimeAdmission | undefined;
  try {
    owner = holder === undefined ? admission : admission.admitStoppedProfile(holder, operation);
    const stateRoot = owner.stateRoot;
    const authorityPath = join(stateRoot, "state.db");
    const processLockRoot = join(offlineMaintenanceWorkspace(operation), isolation.processLockRoot);
    const service = new OfflineSpanRootRepairService(profileBrowserClosure, owner, {
      stateRoot,
      authorityPath,
      processLockRoot,
      busyTimeoutMs: 5000,
    }, clock);
    const report = await service.repair({ runId }, operation);
    if (owner !== admission) owner.release();
    return {
      output: holder === undefined
        ? json ? JSON.stringify(report, null, 2) : formatSpanRootRepairReport(report)
        : json ? JSON.stringify({ profileId: holder, report }, null, 2) : `person ${holder}\n${formatSpanRootRepairReport(report)}`,
      exitCode: 0,
    };
  } catch (error) {
    const custody = { admission: owner ?? admission, restore: operation };
    if (hasUnprovedSourceClosure(error)) throw retainAuthoritySourceClosure([error], custody);
    try {
      if (isOfflineMaintenanceOperationActive(operation)) operation.release();
      if (owner !== admission) owner?.release();
    } catch (cleanup) { throw retainAuthoritySourceClosure([error, cleanup], custody); }
    return refused(error);
  }
}


export async function composeStorageCommand(
  isolation: RuntimeIsolation,
  args: readonly string[],
  clock: Clock = systemClock,
  repoRoot: string = process.cwd(),
  admissionInput?: RuntimeAdmission,
  credentials?: CredentialStore,
): Promise<StorageCommandOutcome> {
  const admission = requireRuntimeAdmission(admissionInput);
  const [subcommand, ...rest] = args;
  if (subcommand === "upgrade") {
    for (let index = 0; index < rest.length; index += 1) {
      const argument = rest[index];
      if (argument === "--plan" || argument === "--json" || argument === "--machine-control") continue;
      return { output: `unsupported storage upgrade argument: ${argument ?? "missing"}\n${STORAGE_USAGE}`, exitCode: 2 };
    }
    const operation = admission.acquireOfflineMaintenance();
    try {
      if (rest.includes("--machine-control")) {
        const allowed = new Set(["--machine-control", "--plan", "--json"]);
        if (rest.some((argument) => !allowed.has(argument)) || new Set(rest).size !== rest.length) {
          operation.release();
          return { output: `unsupported storage upgrade argument: ${rest.find((argument) => !allowed.has(argument)) ?? "duplicate"}\n${STORAGE_USAGE}`, exitCode: 2 };
        }
        const { upgradeStoppedMachineControl } = await import("../../storage/maintenance/upgrade.js");
        const { composeStoppedControlCredentialInventory } = await import("./profile-credential-inventory.js");
        const { hostConfigFacts } = await import("../../../models/config/host-display.js");
        const { workerBootstrapEnvironment } = await import("../../../models/config/secrets.js");
        const report = await upgradeStoppedMachineControl(admission, { plan: rest.includes("--plan"), hostFacts: hostConfigFacts(workerBootstrapEnvironment()) }, clock, composeStoppedControlCredentialInventory, createNativeBrowserProbe);
        operation.release();
        return { output: rest.includes("--json") ? JSON.stringify(report) : `storage upgrade: machine-control ${report.state} (${String(report.profileCount)} profiles)\nruntime access: ${report.runtimeAccess}${report.state === "planned" ? "\nBrowser closure will be checked when the upgrade runs." : ""}`, exitCode: 0 };
      }
      const { upgradeStorage } = await import("../../storage/maintenance/upgrade.js");
      const report = await upgradeStorage(profileBrowserClosure, admission,{ stateRoot: admission.stateRoot,
        processLockRoot: join(offlineMaintenanceWorkspace(operation), isolation.processLockRoot), plan: rest.includes("--plan") }, clock, operation);
      operation.release();
      return { output: rest.includes("--json") ? JSON.stringify(report, null, 2) : [
        `storage upgrade: ${report.state} (v${String(report.fromSchemaVersion)} → v${String(report.toSchemaVersion)})`,
        "credentials: unchanged",
        ...(report.compaction === "failed" ? ["compaction: failed; the store is upgraded but larger than needed"] : []),
        ...(report.diagnostics === undefined ? [] : [
          `diagnostic stages: ${String(report.diagnostics.reclaimedStages)} reclaimed, ${String(report.diagnostics.retainedStages)} retained${report.diagnostics.capacityWarning ? "; retained evidence remains budget-accounted" : ""}`,
        ]),
      ].join("\n"), exitCode: 0 };
    } catch (error) {
      if (error instanceof OfflineMaintenanceOperationUnavailableError && error.reason === "offline-maintenance-already-consumed") throw error;
      if (hasUnprovedSourceClosure(error)) throw retainAuthoritySourceClosure([error], { admission, restore: operation });
      operation.release();
      // Unvalidated parser/OS error text can contain input. Emit only a named outcome.
      const unavailable = error instanceof StorageMaintenanceCustodyUnavailableError
        && error.constructor === StorageMaintenanceCustodyUnavailableError && error.cause === undefined;
      const code = unavailable ? "STORAGE_MAINTENANCE_CUSTODY_UNAVAILABLE"
        : error instanceof Error ? /^([a-z]+(?:-[a-z]+)+)(?:[: {]|$)/u.exec(error.message)?.[1] : undefined;
      const candidateKey = error instanceof Error ? /\{ key: ([A-Za-z0-9.*_-]+) \}/u.exec(error.message)?.[1] : undefined;
      const key = candidateKey !== undefined && SETTINGS_CATALOG.some((row) => row.key === candidateKey
        || (row.key.startsWith("urls.") && candidateKey.startsWith(`${row.key}.`))) ? candidateKey : undefined;
      const report = { state: "refused-or-incomplete", code: code ?? "upgrade-validation-failed", ...(key === undefined ? {} : { key }) };
      return { output: rest.includes("--json") ? JSON.stringify(report) : unavailable
        ? `storage upgrade: ${report.code} — ${ERROR_CATALOG.STORAGE_MAINTENANCE_CUSTODY_UNAVAILABLE.text}`
        : `storage upgrade: ${report.code}${key === undefined ? "" : ` { key: ${key} }`}; inspect state before retrying`, exitCode: 1 };
    }
  }
  if (subcommand === "repair-span-root") return repairSpanRootCommand(isolation, rest, clock, repoRoot, admission);
  if (subcommand !== "doctor") {
    return { output: STORAGE_USAGE, exitCode: subcommand === undefined ? 1 : 2 };
  }
  const json = rest.includes("--json");
  const doctor = (owner: RuntimeAdmission, store: CredentialStore | undefined) => doctorAuthorityStorage(owner, {
    stateRootTrustAnchor: resolve(owner.stateRoot, ".."),
    stateRoot: owner.stateRoot,
    authorityPath: join(owner.stateRoot, "state.db"),
    backupDirectory: join(owner.stateRoot, "backups", "authority"),
    busyTimeoutMs: 5000,
  }, clock, store);
  const healthy = (report: StorageDoctorReport) => report.authority.state === "healthy"
    && report.recovery.state === "clear"
    && report.spanAuthority.state === "reconciled"
    && report.protectedSettings.state === "available";
  if (!admission.isInstallation()) {
    const report = await doctor(admission, credentials);
    return { output: json ? JSON.stringify(report, null, 2) : formatReport(report), exitCode: healthy(report) ? 0 : 1 };
  }
  const { ready, signedIn, notChecked } = selectPersonStores(admission);
  if (signedIn === null) {
    return { output: `storage doctor REFUSED — ${PERSON_STORE_SIGN_IN_REQUIRED}`, exitCode: 1 };
  }
  const profiles: Array<{ profileId: string; report: StorageDoctorReport }> = [];
  for (const profileId of [signedIn]) {
    const owner = admission.admitProfile(profileId);
    try { profiles.push({ profileId, report: await doctor(owner, createCredentialStore({ admission: owner, stateRoot: owner.stateRoot })) }); }
    finally { owner.release(); }
  }
  return {
    output: json ? JSON.stringify({ profiles, ...(ready.length > 1 ? { notChecked } : {}) }, null, 2)
      : [...profiles.map(({ profileId, report }) => `person ${profileId}\n${formatReport(report)}`),
        ...(ready.length > 1 ? notChecked.map(({ profileId }) => `person ${profileId}: not checked, signed out`) : [])].join("\n\n"),
    exitCode: profiles.every(({ report }) => healthy(report)) ? 0 : 1,
  };
}
