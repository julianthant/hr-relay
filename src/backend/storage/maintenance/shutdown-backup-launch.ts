import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { systemClock, type Clock } from "../../../rules/time/clock.js";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import { inspectStoppedStore, storeOwner } from "../admission/stopped-store-witness.js";
import { lstatMaybe } from "../admission/process-root.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import type { OfflineMaintenanceOperation, RuntimeLifetimeLock } from "../admission/lifetime-lock.js";
import { fsyncPath, writePrivateStage } from "../private-path.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../source-closure.js";
import { AuthorityDatabase } from "../sqlite/authority-database.js";
import { createReadonlyAuthoritySnapshot, withReusableReadonlyAuthoritySnapshots } from "../sqlite/readonly-authority-snapshot.js";
import { hasPendingShutdownBackupRetirement, resumeShutdownBackupRetirement } from "./clean-shutdown-backups.js";
import { assertMaintenanceCustodyAvailable, maintenanceCustodyAvailable, StorageMaintenanceCustodyUnavailableError } from "./custody-availability.js";
import { assertStoppedProfileResourcesClosed } from "./profile-custody.js";
import { backupRefusalMessage, isBackupRefusal, verifyWindowsBackup, windowsBackupScope, withWindowsBackupCustody } from "./windows-backup-custody.js";
import { assertStoppedBackupClosure, prepareStoppedBackupClosure, type ProfileBrowserClosure } from "./profile-inventory.js";

export const FINISH_SHUTDOWN_BACKUP = "finish-shutdown-backup";

export type ShutdownBackup = (workspace: string, lifetime: RuntimeLifetimeLock, clock: Clock) => Promise<void>;

const pendingShutdownBackupPath = (workspace: string) => join(workspace, rebuildRuntimeIsolation.stateRoot, "shutdown-backup.pending.json");

const PendingShutdownBackupSchema = z.strictObject({ people: z.array(z.uuid()).min(1), stopping: z.literal(true).optional() });

export function writePendingShutdownBackup(workspace: string, people: readonly string[], stopping?: true): void {
  const path = pendingShutdownBackupPath(workspace), directory = dirname(path), stage = `${path}.stage`;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  rmSync(stage, { force: true });
  writePrivateStage(stage, Buffer.from(JSON.stringify({ people, stopping })));
  renameSync(stage, path);
  fsyncPath(directory);
}

export function addPendingShutdownBackup(workspace: string, people: readonly string[], stopping?: true): void {
  writePendingShutdownBackup(workspace, [...new Set([...readPendingShutdownBackup(workspace) ?? [], ...people])], hasPendingShutdownBackup(workspace) ? undefined : stopping);
}

export function hasPendingShutdownBackup(workspace: string): boolean {
  const record = pendingShutdownBackupRecord(workspace);
  return record !== undefined && record.stopping === undefined;
}

function pendingShutdownBackupRecord(workspace: string): z.infer<typeof PendingShutdownBackupSchema> | undefined {
  const path = pendingShutdownBackupPath(workspace);
  const status = lstatMaybe(path);
  if (status === undefined) return undefined;
  if (!status.isFile()) throw new Error("Invalid pending shutdown backup record type.");
  return PendingShutdownBackupSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

export function readPendingShutdownBackup(workspace: string): ReadonlySet<string> | undefined {
  const record = pendingShutdownBackupRecord(workspace);
  return record === undefined ? undefined : new Set(record.people);
}

export function removePendingShutdownBackup(workspace: string): void {
  rmSync(pendingShutdownBackupPath(workspace), { force: true });
  fsyncPath(dirname(pendingShutdownBackupPath(workspace)));
}

function settlePendingShutdownBackup(workspace: string, settled: ReadonlySet<string>): void {
  const noted = readPendingShutdownBackup(workspace);
  if (noted === undefined) return;
  const remaining = [...noted].filter(person => !settled.has(person));
  if (remaining.length === 0) removePendingShutdownBackup(workspace);
  else writePendingShutdownBackup(workspace, remaining);
}

function dropUnregisteredPeople(workspace: string, registered: ReadonlySet<string>): void {
  const record = pendingShutdownBackupRecord(workspace);
  if (record === undefined) return;
  const remaining = record.people.filter(person => registered.has(person));
  if (remaining.length === record.people.length) return;
  if (remaining.length === 0) removePendingShutdownBackup(workspace);
  else writePendingShutdownBackup(workspace, remaining, record.stopping);
}

const registeredPeople = (machine: RuntimeAdmission): ReadonlySet<string> => new Set(machine.readProfileRegistry().profiles.map(profile => profile.profileId));

export class AutomaticShutdownBackupError extends Error {
  readonly code = "STORAGE_AUTOMATIC_BACKUP_FAILED";
  constructor(cause: unknown, readonly windowsWarning = false) {
    super(ERROR_CATALOG.STORAGE_AUTOMATIC_BACKUP_FAILED.text, { cause });
    this.name = "AutomaticShutdownBackupError";
  }
  reportWindowsFailure() {
    process.stderr.write(`[dashboard] ${backupRefusalMessage(this.cause)}\n`);
  }
}

type StartupReceiptIssuer = Readonly<{ machine: RuntimeAdmission; profileId: string; build: string }>;

type EvidencePlanClaim = ReturnType<typeof AuthorityDatabase.stopped.takeShutdownEvidencePlan>;

function issueStartupReceipt({ machine, profileId, build }: StartupReceiptIssuer, source: Readonly<{ assertUnchanged: () => void }>, claim: EvidencePlanClaim): void {
  source.assertUnchanged();
  AuthorityDatabase.stopped.issueShutdownStartupReceipt(machine, profileId, build, claim);
  try { source.assertUnchanged(); }
  catch (error) {
    AuthorityDatabase.stopped.removeShutdownStartupReceipt(machine, profileId);
    throw error;
  }
}

type StoppedPerson = Readonly<{
  admission: RuntimeAdmission;
  operation: OfflineMaintenanceOperation;
  clock: Clock;
  processLockRoot: string;
  browserClosure: ProfileBrowserClosure;
  receipt: StartupReceiptIssuer;
}>;

async function backupStoppedPerson({ admission, operation, clock, processLockRoot, browserClosure, receipt }: StoppedPerson): Promise<void> {
  const path = join(admission.stateRoot, "state.db");
  admission.upgrade.assertStoppedAuthorityBackup(path, processLockRoot);
  admission.checks.assertReadOnlyAuthorityDatabase(path);
  const claim = AuthorityDatabase.stopped.takeShutdownEvidencePlan(receipt.machine, receipt.profileId, receipt.build);
  const source = createReadonlyAuthoritySnapshot(path);
  try {
    assertStoppedProfileResourcesClosed(AuthorityDatabase.stopped.readProfileSessionLeases(admission));
    source.assertUnchanged();
    const closure = await prepareStoppedBackupClosure({
      workerDirectory: input => browserClosure.workerDirectory(input),
      async probeClosed(...args) {
        await browserClosure.probeClosed(...args);
        source.assertUnchanged();
      },
    }, admission, operation, { clock, processLockRoot });
    const scope = windowsBackupScope();
    if (scope) scope.verify = () => {
      assertStoppedBackupClosure(closure, admission, operation);
      source.assertUnchanged();
      assertStoppedProfileResourcesClosed(AuthorityDatabase.stopped.readProfileSessionLeases(admission));
    };
    const { backupStoppedAuthority } = await import("./upgrade.js");
    source.assertUnchanged();
    const capture = () => backupStoppedAuthority(closure, admission, { stateRoot: admission.stateRoot, clock, processLockRoot, restore: operation, trigger: "graceful-drain" });
    const report = await (scope ? withReusableReadonlyAuthoritySnapshots(capture) : capture());
    const manifest = report.manifests.at(-1);
    if (manifest === undefined) throw new Error("shutdown-backup-result-missing");
    const backupPath = join(admission.stateRoot, "backups", "authority", manifest.backupFileName);
    source.assertUnchanged();
    assertStoppedProfileResourcesClosed(AuthorityDatabase.stopped.readProfileSessionLeases(admission));
    const { retainCleanShutdownBackups } = await import("./clean-shutdown-backups.js");
    source.assertUnchanged();
    const retain = () => retainCleanShutdownBackups(admission, clock, { manifestPath: `${backupPath}.manifest.json`, backupPath, manifest });
    if (!scope) await retain();
    source.assertUnchanged();
    verifyWindowsBackup();
    inspectStoppedStore(storeOwner(receipt.machine, receipt.profileId), "stop");
    issueStartupReceipt(receipt, source, claim);
    if (scope && !scope.complete) throw new Error("windows-backup-publication-missing");
    scope?.complete?.();
    if (scope) await retain();
  } catch (error) {
    try { source.dispose(); }
    catch (cleanup) { throw retainAuthoritySourceClosure([error, cleanup], { snapshot: source }); }
    throw error;
  }
  source.dispose();
}

type LaunchOptions = {
  readonly withStoppedMachineStorage: <Result>(workspace: string, lifetime: RuntimeLifetimeLock,
    work: (machine: RuntimeAdmission, owned: RuntimeAdmission[]) => Promise<Result>) => Promise<Result>;
  readonly isStartupProfileHeld: (lifetime: RuntimeLifetimeLock, profileId: string) => boolean;
  readonly profileBrowserClosure: ProfileBrowserClosure;
  readonly startupBuild: () => string;
};

async function backupOne(receipt: StartupReceiptIssuer, owned: RuntimeAdmission[], browserClosure: ProfileBrowserClosure,
  { workspace, clock, operation }: { workspace: string; clock: Clock; operation: OfflineMaintenanceOperation }) {
  const { machine, profileId } = receipt;
  if (hasPendingShutdownBackupRetirement(join(machine.stateRoot, "profiles", profileId))) {
    const repair = machine.profiles.admitStoppedProfileRepair(profileId, operation);
    owned.push(repair);
    await resumeShutdownBackupRetirement(repair, clock);
  }
  const admission = machine.profiles.admitStoppedProfileBackup(profileId, operation);
  owned.push(admission);
  const processLockRoot = join(workspace, rebuildRuntimeIsolation.processLockRoot);
  const capture = () => backupStoppedPerson({ admission, operation, clock, processLockRoot, browserClosure, receipt });
  await AuthorityDatabase.stopped.withUpgradeInspections(() => process.platform === "win32" ? capture() : withReusableReadonlyAuthoritySnapshots(capture),
    join(admission.stateRoot, "state.db"));
}

function refuseWindowsBackup(machine: RuntimeAdmission, operation: OfflineMaintenanceOperation, error: unknown): never {
  if (!isBackupRefusal(error)) throw error;
  machine.machine.assertOfflineMaintenance(operation);
  throw new AutomaticShutdownBackupError(error, true);
}

function notedBackup(run: (workspace: string, lifetime: RuntimeLifetimeLock, clock: Clock) => Promise<ReadonlySet<string>>): ShutdownBackup {
  return async (workspace, lifetime, clock) => {
    try {
      settlePendingShutdownBackup(workspace, await run(workspace, lifetime, clock));
    } catch (error) {
      if (process.platform !== "win32" || !(error instanceof AutomaticShutdownBackupError) || !error.windowsWarning || hasUnprovedSourceClosure(error)) throw error;
      lifetime.assertHeld();
      error.reportWindowsFailure();
    }
  };
}

function registeredBackup({ withStoppedMachineStorage, isStartupProfileHeld, profileBrowserClosure, startupBuild }: LaunchOptions) {
  function shutdownBackupPeople(machine: RuntimeAdmission, lifetime: RuntimeLifetimeLock) {
    return machine.readProfileRegistry().profiles.filter(profile => profile.lifecycle === "ready" && profile.credentialState === "saved" && !isStartupProfileHeld(lifetime, profile.profileId));
  }

  async function backupRegisteredPeopleAtCleanShutdown(workspace: string, lifetime: RuntimeLifetimeLock,
    clock: Clock = systemClock, only?: ReadonlySet<string>): Promise<ReadonlySet<string>> {
    lifetime.assertHeld();
    if (!existsSync(join(workspace, ".tracker", "control", "installation.json"))) throw new Error("shutdown-backup-installation-missing");
    try {
      return await withStoppedMachineStorage(workspace, lifetime, async (machine, owned) => {
        const operation = machine.machine.maintenanceOperation();
        operation.consume();
        const ready = shutdownBackupPeople(machine, lifetime).filter(profile => only === undefined || only.has(profile.profileId));
        if (ready.length !== 0 && process.platform !== "win32") assertMaintenanceCustodyAvailable("backup");
        const registered = registeredPeople(machine);
        const settled = new Set([...only ?? []].filter(person => !registered.has(person)));
        for (const row of ready) {
          const receipt = { machine, profileId: row.profileId, build: startupBuild() };
          const run = () => backupOne(receipt, owned, profileBrowserClosure, { workspace, clock, operation });
          if (process.platform === "win32") await withWindowsBackupCustody(machine, row.profileId, run).catch((error: unknown) => refuseWindowsBackup(machine, operation, error));
          else await run();
          settled.add(row.profileId);
        }
        return settled;
      });
    } catch (error) {
      if (error instanceof StorageMaintenanceCustodyUnavailableError && error.constructor === StorageMaintenanceCustodyUnavailableError && error.cause === undefined && !hasUnprovedSourceClosure(error)) throw error;
      throw error instanceof AutomaticShutdownBackupError ? error : new AutomaticShutdownBackupError(error);
    }
  }

  function noteShutdownBackup(workspace: string, machine: RuntimeAdmission, lifetime: RuntimeLifetimeLock): void {
    if (process.platform !== "win32" && !maintenanceCustodyAvailable()) return;
    dropUnregisteredPeople(workspace, registeredPeople(machine));
    const people = shutdownBackupPeople(machine, lifetime).map(profile => profile.profileId);
    if (people.length > 0) addPendingShutdownBackup(workspace, people, true);
  }

  const backupNotedPeopleAtCleanShutdown = notedBackup(backupRegisteredPeopleAtCleanShutdown);

  return { backupRegisteredPeopleAtCleanShutdown, backupNotedPeopleAtCleanShutdown, noteShutdownBackup, shutdownBackupPeople, withStoppedMachineStorage };
}

export function createShutdownBackupLaunch(options: LaunchOptions) {
  const { backupRegisteredPeopleAtCleanShutdown, backupNotedPeopleAtCleanShutdown, noteShutdownBackup,
    shutdownBackupPeople, withStoppedMachineStorage } = registeredBackup(options);
  function detachedShutdownBackup(launch: Readonly<{ command: string; prefixArgs: readonly string[]; environment: NodeJS.ProcessEnv; cwd: string }>,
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

  return { backupRegisteredPeopleAtCleanShutdown, backupNotedPeopleAtCleanShutdown, detachedShutdownBackup, noteShutdownBackup };
}
