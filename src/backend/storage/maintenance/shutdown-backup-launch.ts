import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { systemClock, type Clock } from "../../../rules/time/clock.js";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import type { RuntimeLifetimeLock } from "../admission/lifetime-lock.js";
import { fsyncPath, writePrivateStage } from "../private-path.js";
import { hasUnprovedSourceClosure } from "../source-closure.js";
import { AuthorityDatabase } from "../sqlite/authority-database.js";
import { hasPendingShutdownBackupRetirement, resumeShutdownBackupRetirement } from "./clean-shutdown-backups.js";
import { assertMaintenanceCustodyAvailable, StorageMaintenanceCustodyUnavailableError } from "./custody-availability.js";
import { assertStoppedProfileResourcesClosed } from "./profile-custody.js";
import { prepareStoppedBackupClosure, type ProfileBrowserClosure } from "./profile-inventory.js";

/** The storage command a detached quit-time backup finisher runs: `storage finish-shutdown-backup <workspace> <profileId>...`. */
export const FINISH_SHUTDOWN_BACKUP = "finish-shutdown-backup";

export type ShutdownBackup = (workspace: string, lifetime: RuntimeLifetimeLock, clock: Clock) => Promise<void>;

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

export class AutomaticShutdownBackupError extends Error {
  readonly code = "STORAGE_AUTOMATIC_BACKUP_FAILED";
  constructor(cause: unknown) { super(ERROR_CATALOG.STORAGE_AUTOMATIC_BACKUP_FAILED.text, { cause }); this.name = "AutomaticShutdownBackupError"; }
}

export function createShutdownBackupLaunch({ withStoppedMachineStorage, isStartupProfileHeld, profileBrowserClosure }: {
  readonly withStoppedMachineStorage: <Result>(workspace: string, lifetime: RuntimeLifetimeLock,
    work: (machine: RuntimeAdmission, owned: RuntimeAdmission[]) => Promise<Result>) => Promise<Result>;
  readonly isStartupProfileHeld: (lifetime: RuntimeLifetimeLock, profileId: string) => boolean;
  readonly profileBrowserClosure: ProfileBrowserClosure;
}) {
  function shutdownBackupPeople(machine: RuntimeAdmission, lifetime: RuntimeLifetimeLock) {
    // A person held at startup was never opened this run and keeps their pre-upgrade backup; their store may still be at an older schema.
    return machine.readProfileRegistry().profiles.filter(profile => profile.lifecycle === "ready" && profile.credentialState === "saved" && !isStartupProfileHeld(lifetime, profile.profileId));
  }

  /** Returns the people whose backup was verified. `only` limits the people considered for backup. */
  async function backupRegisteredPeopleAtCleanShutdown(workspace: string, lifetime: RuntimeLifetimeLock,
    clock: Clock = systemClock, only?: ReadonlySet<string>): Promise<ReadonlySet<string>> {
    lifetime.assertHeld();
    if (!existsSync(join(workspace, ".tracker", "control", "installation.json"))) throw new Error("shutdown-backup-installation-missing");
    try {
      return await withStoppedMachineStorage(workspace, lifetime, async (machine, owned) => {
        const operation = machine.machine.maintenanceOperation(); operation.consume();
        const ready = shutdownBackupPeople(machine, lifetime).filter(profile => only === undefined || only.has(profile.profileId));
        if (ready.length !== 0) assertMaintenanceCustodyAvailable("backup");
        const verified = new Set<string>();
        for (const row of ready) {
          if (hasPendingShutdownBackupRetirement(join(machine.stateRoot, "profiles", row.profileId))) {
            const repair = machine.profiles.admitStoppedProfileRepair(row.profileId, operation); owned.push(repair);
            await resumeShutdownBackupRetirement(repair, clock);
          }
          const admission = machine.profiles.admitStoppedProfileBackup(row.profileId, operation); owned.push(admission);
          assertStoppedProfileResourcesClosed(AuthorityDatabase.readProfileMaintenanceInventory(admission));
          const processLockRoot = join(workspace, rebuildRuntimeIsolation.processLockRoot);
          const closure = await prepareStoppedBackupClosure(profileBrowserClosure, admission, operation, clock, processLockRoot);
          const { backupStoppedAuthority } = await import("./upgrade.js");
          const report = await backupStoppedAuthority(closure, admission, admission.stateRoot, clock, processLockRoot, operation, "graceful-drain");
          const manifest = report.manifests.at(-1); if (manifest === undefined) throw new Error("shutdown-backup-result-missing");
          const backupPath = join(admission.stateRoot, "backups", "authority", manifest.backupFileName);
          assertStoppedProfileResourcesClosed(AuthorityDatabase.readProfileMaintenanceInventory(admission));
          const { retainCleanShutdownBackups } = await import("./clean-shutdown-backups.js");
          await retainCleanShutdownBackups(admission, clock, { manifestPath: `${backupPath}.manifest.json`, backupPath, manifest });
          verified.add(row.profileId);
        }
        return verified;
      });
    } catch (error) {
      if (error instanceof StorageMaintenanceCustodyUnavailableError && error.constructor === StorageMaintenanceCustodyUnavailableError && error.cause === undefined && !hasUnprovedSourceClosure(error)) throw error;
      throw new AutomaticShutdownBackupError(error);
    }
  }

  /**
   * The quit-time backup of the stopped store runs in a detached process so the dashboard exits at once. The finisher takes the
   * lifetime lock this process releases, so it never runs beside a dashboard; a killed finisher leaves no manifest, so nothing counts.
   */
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

  return { backupRegisteredPeopleAtCleanShutdown, detachedShutdownBackup };
}
