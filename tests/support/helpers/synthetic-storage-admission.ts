import { prepareStoppedBackupClosure, type ProfileBrowserClosure } from "../../../src/backend/storage/maintenance/profile-inventory.js";
import { createBoundProfileCredentialStore, findProfileFixtureAdmission, withOfflineMaintenance } from "./admission-fixture.js";
import { findProfileFixtureInWorkspace } from "./synthetic-database-admission.js";
import { withAuthorityDatabaseReadOnly as realWithAuthorityDatabaseReadOnly } from "../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { inspectAuthorityBackupReadOnly as realInspectAuthorityBackupReadOnly, openAuthorityBackupSourceReadOnly as realOpenAuthorityBackupSourceReadOnly } from "../../../src/backend/storage/sqlite/backup-inspection.js";
import { RuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";
import { basename, dirname, join, resolve } from "node:path";
import { AuthorityBackupService as RealAuthorityBackupService, verifyBackupManifestAtPath as realVerifyBackupManifestAtPath } from "../../../src/backend/storage/sqlite/backup-service.js";
import { OfflineAuthorityRestoreService as RealOfflineAuthorityRestoreService } from "../../../src/backend/storage/sqlite/offline-restore.js";
import { backupStoppedAuthority as realBackupStoppedAuthority, upgradeStorage as realUpgradeStorage } from "../../../src/backend/storage/maintenance/upgrade.js";
import { doctorAuthorityStorage as realDoctorAuthorityStorage } from "../../../src/backend/storage/sqlite/storage-doctor.js";
import type { composeStorageCommand as realComposeStorageCommand } from "../../../src/backend/transports/cli/storage-command.js";
import { createCredentialStore as realCreateCredentialStore } from "../../../src/backend/storage/configuration/credential-store.js";
import type { composeTestDataCommand as realComposeTestDataCommand } from "../../../src/backend/app/test-data/compose.js";
import { AuthorityHealthPreflightRunner as RealAuthorityHealthPreflightRunner } from "../../../src/backend/storage/sqlite/authority-health-runner.js";

export * from "../../../src/backend/storage/sqlite/index.js";
export * from "../../../src/backend/storage/sqlite/backup-service.js";
export * from "../../../src/backend/storage/sqlite/offline-restore.js";
export * from "../../../src/backend/storage/sqlite/storage-doctor.js";
export * from "../../../src/backend/storage/sqlite/storage-recovery-status.js";
export * from "../../../src/backend/storage/maintenance/upgrade.js";
export * from "../../../src/backend/storage/configuration/credential-store.js";
export type { TestDataComposeDependencies } from "../../../src/backend/app/test-data/compose.js";
export * from "../../../src/backend/storage/sqlite/authority-health-runner.js";
export { AuthorityDatabase } from "./synthetic-database-admission.js";
export function inspectAuthorityBackupReadOnly(path: string, expectedSchemaVersion?: number, busyTimeoutMs?: number) {
  return realInspectAuthorityBackupReadOnly(readAdmission(path), path, expectedSchemaVersion, busyTimeoutMs);
}
export function openAuthorityBackupSourceReadOnly(path: string, busyTimeoutMs?: number) {
  return realOpenAuthorityBackupSourceReadOnly(readAdmission(path), path, busyTimeoutMs);
}
export function withAuthorityDatabaseReadOnly<Result>(path: string, read: Parameters<typeof realWithAuthorityDatabaseReadOnly<Result>>[2],
  busyTimeoutMs?:number): Result {
  return realWithAuthorityDatabaseReadOnly(readAdmission(path), path, read,busyTimeoutMs);
}
export function syntheticStateRoot(root: string): RuntimeAdmission {
  const stateRoot = resolve(root);
  const profile = findProfileFixtureAdmission(stateRoot);
  if (profile !== undefined) return profile;
  return RuntimeAdmission.issue.syntheticRoots(stateRoot, join(stateRoot, "artifacts"));
}

function readAdmission(path: string): RuntimeAdmission {
  return findProfileFixtureAdmission(backupRoot(path)) ?? RuntimeAdmission.issue.syntheticFixture(path);
}

function backupRoot(path: string): string {
  const directory = dirname(resolve(path));
  return basename(directory) === "authority" && basename(dirname(directory)) === "backups"
    ? dirname(dirname(directory)) : directory;
}

export class AuthorityBackupService extends RealAuthorityBackupService {
  constructor(source: ConstructorParameters<typeof RealAuthorityBackupService>[1], input: ConstructorParameters<typeof RealAuthorityBackupService>[2],
    clock?: ConstructorParameters<typeof RealAuthorityBackupService>[3]) {
    const directory = (input as { directory: string }).directory;
    super(syntheticStateRoot(backupRoot(join(directory, "copy.sqlite"))), source, input, clock);
  }
}

export class OfflineAuthorityRestoreService extends RealOfflineAuthorityRestoreService {
  constructor(browserClosure: ProfileBrowserClosure, input: ConstructorParameters<typeof RealOfflineAuthorityRestoreService>[2],
    rebuild: ConstructorParameters<typeof RealOfflineAuthorityRestoreService>[3],
    { clock, files, credentials }: {
      clock?: ConstructorParameters<typeof RealOfflineAuthorityRestoreService>[4];
      files?: ConstructorParameters<typeof RealOfflineAuthorityRestoreService>[5];
      credentials?: ConstructorParameters<typeof RealOfflineAuthorityRestoreService>[6];
    } = {}) {
    super(browserClosure, RuntimeAdmission.issue.syntheticFixture((input as { authorityPath: string }).authorityPath), input, rebuild, clock, files, credentials);
  }
}

export async function verifyBackupManifestAtPath(path: string) {
  return realVerifyBackupManifestAtPath(syntheticStateRoot(backupRoot(path)), path);
}

export async function backupStoppedAuthority(browserClosure: ProfileBrowserClosure, stateRoot: string, clock: Parameters<typeof realBackupStoppedAuthority>[2]["clock"],
  { processLockRoot, heldRestore }: { processLockRoot: string; heldRestore?: Parameters<typeof realBackupStoppedAuthority>[2]["restore"] }) {
  const admission = syntheticStateRoot(stateRoot);
  return heldRestore === undefined
    ? withOfflineMaintenance(admission, operation => prepareStoppedBackupClosure(browserClosure, admission, operation, { clock, processLockRoot }).then(closure =>
      realBackupStoppedAuthority(closure, admission, { stateRoot, clock, processLockRoot, restore: operation, trigger: "schema-migration" })))
    : prepareStoppedBackupClosure(browserClosure, admission, heldRestore, { clock, processLockRoot }).then(closure =>
      realBackupStoppedAuthority(closure, admission, { stateRoot, clock, processLockRoot, restore: heldRestore, trigger: "schema-migration" }));
}

export async function upgradeStorage(browserClosure: ProfileBrowserClosure, input: Parameters<typeof realUpgradeStorage>[2], clock: Parameters<typeof realUpgradeStorage>[3]["clock"],
  operation?: Parameters<typeof realUpgradeStorage>[3]["restore"]) {
  const admission = syntheticStateRoot(input.stateRoot);
  return operation === undefined
    ? withOfflineMaintenance(admission, issued => realUpgradeStorage(browserClosure, admission, input, { clock, restore: issued }))
    : realUpgradeStorage(browserClosure, admission, input, { clock, restore: operation });
}

export async function doctorAuthorityStorage(options: Parameters<typeof realDoctorAuthorityStorage>[1], clock?: Parameters<typeof realDoctorAuthorityStorage>[2]) {
  const authorityPath = resolve((options as { authorityPath: string }).authorityPath);
  const admission = findProfileFixtureAdmission(dirname(authorityPath)) ?? RuntimeAdmission.issue.syntheticFixture(authorityPath);
  return realDoctorAuthorityStorage(admission, options, clock);
}

export class AuthorityHealthPreflightRunner extends RealAuthorityHealthPreflightRunner {
  constructor(input: ConstructorParameters<typeof RealAuthorityHealthPreflightRunner>[1],
    clock?: ConstructorParameters<typeof RealAuthorityHealthPreflightRunner>[2]) {
    super(RuntimeAdmission.issue.syntheticFixture((input as {authorityPath:string}).authorityPath),input,clock);
  }
}

export async function composeStorageCommand(isolation: Parameters<typeof realComposeStorageCommand>[0],
  args: Parameters<typeof realComposeStorageCommand>[1], clock?: Parameters<typeof realComposeStorageCommand>[2],
  repoRoot: string = process.cwd()) {
  const { composeStorageCommand: realComposeStorageCommand } = await import("../../../src/backend/transports/cli/storage-command.js");
  const profile = findProfileFixtureInWorkspace(repoRoot);
  return realComposeStorageCommand(isolation, args, clock, { admission: profile ?? syntheticStateRoot(resolve(repoRoot, isolation.stateRoot)) });
}

export function createCredentialStore(options: Omit<Parameters<typeof realCreateCredentialStore>[0],"admission">) {
  const profile = findProfileFixtureAdmission(options.stateRoot);
  return profile === undefined ? realCreateCredentialStore({ ...options, admission: syntheticStateRoot(options.stateRoot) })
    : createBoundProfileCredentialStore(profile, options);
}


export async function composeTestDataCommand(isolation: Parameters<typeof realComposeTestDataCommand>[1],
  args: Parameters<typeof realComposeTestDataCommand>[2], root: string,
  dependencies: Parameters<typeof realComposeTestDataCommand>[3]["dependencies"]) {
  const { composeTestDataCommand: realComposeTestDataCommand } = await import("../../../src/backend/app/test-data/compose.js");
  return realComposeTestDataCommand(syntheticStateRoot(resolve(root, isolation.stateRoot)), isolation, args, { repoRoot: root, dependencies });
}
