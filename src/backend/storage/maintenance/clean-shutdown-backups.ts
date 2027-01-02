import { publishWindowsPrivateFile } from "../windows-private-path.js";
import { removeBackupEntry, verifyWindowsBackup } from "./windows-backup-custody.js";
import { assertWindowsBackupSelfContained, backupCounts, requireCompletedBackup } from "../sqlite/backup-manifests.js";
import { fileStatus } from "../file-identity.js";
import { assertMaintenanceCustodyAvailable } from "./custody-availability.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { inventoryFileIdentity } from "./profile-inventory.js";
import { existsSync, readdirSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Clock } from "../../../rules/time/clock.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { noSymlinkAncestry, readPrivateFile } from "../configuration/credential-safe-file.js";
import { fsyncPath, privatePathRejects } from "../private-path.js";
import { AuthorityDatabase } from "../sqlite/authority-database.js";
import { LOG_DATABASE_NAMES } from "../events/log-mutations.js";
import { backupLogPaths, parseBackupManifestFile, verifyBackupBytesAtPath, verifyBackupLogFile, verifyBackupLogFiles, type VerifiedBackup } from "../sqlite/backup-service.js";
import { AuthorityBackupManifestSchema, type AuthorityBackupManifest } from "../sqlite/recovery-contracts.js";

const ShutdownManifest = /^authority-g\d+-\d+-[0-9a-f-]{36}\.shutdown\.sqlite\.manifest\.json$/u;
const Retiring = ".retiring";

function retirementPaths(root: string): string[] {
  const directory = join(root, "backups", "authority");
  noSymlinkAncestry(directory, new Map());
  const metadata = fileStatus(directory, true);
  if (metadata === undefined) return [];
  if (!metadata.isDirectory() || privatePathRejects(directory, metadata, "group-write")) throw new Error("shutdown-backup-directory-unsafe");
  return readdirSync(directory).filter(name => name.endsWith(Retiring)).map(name => {
    if (!ShutdownManifest.test(name.slice(0, -Retiring.length))) throw new Error("shutdown-backup-retirement-unowned");
    return join(directory, name);
  }).filter(backupCounts).sort();
}

export function hasPendingShutdownBackupRetirement(root: string): boolean { return retirementPaths(root).length !== 0; }

function assertFilesUnchanged(files: readonly ReturnType<typeof inventoryFileIdentity>[]) {
  if (files.some(file => canonicalJsonStringify(file) !== canonicalJsonStringify(inventoryFileIdentity(file.path)))) throw new Error("shutdown-backup-retirement-changed");
}

type CheckedShutdownBackup = VerifiedBackup & { files: ReturnType<typeof inventoryFileIdentity>[] };

async function checkedShutdownBackup(admission: RuntimeAdmission, manifestPath: string): Promise<VerifiedBackup> {
  const manifest = parseBackupManifestFile(manifestPath), binding = admission.profileBinding;
  if (manifest.installationId !== binding.installationId || manifest.profileId !== binding.profileId
    || manifest.sourceDatabaseIdentity !== AuthorityDatabase.stopped.sourceDatabaseIdentity(admission.upgrade.authorityBackupExpectedSource())) throw new Error("shutdown-backup-retention-foreign");
  const backupPath = join(dirname(manifestPath), manifest.backupFileName);
  await verifyBackupBytesAtPath(backupPath, manifest);
  await verifyBackupLogFiles(backupPath, manifest);
  return { manifestPath, backupPath, manifest };
}

async function shutdownBackups(admission: RuntimeAdmission, known: readonly CheckedShutdownBackup[] = []) {
  const directory = join(admission.stateRoot, "backups", "authority");
  const checked: CheckedShutdownBackup[] = [];
  for (const name of readdirSync(directory).filter(name => ShutdownManifest.test(name))) {
    const manifestPath = join(directory, name), backupPath = join(directory, name.slice(0, -".manifest.json".length));
    if (!backupCounts(manifestPath)) continue;
    const logFiles = parseBackupManifestFile(manifestPath).logFiles;
    const files = [manifestPath, backupPath, ...(logFiles === undefined ? [] : backupLogPaths(backupPath))].map(inventoryFileIdentity);
    const prior = known.find(value => value.manifestPath === join(directory, name) && canonicalJsonStringify(value.files) === canonicalJsonStringify(files));
    const proof = prior ?? await checkedShutdownBackup(admission, join(directory, name));
    assertFilesUnchanged(files);
    if (name !== `${proof.manifest.backupFileName}.manifest.json`) throw new Error("shutdown-backup-retention-invalid");
    assertWindowsBackupSelfContained(backupPath);
    checked.push({ ...proof, files });
  }
  return checked.sort((left, right) => Date.parse(right.manifest.createdAt) - Date.parse(left.manifest.createdAt)
    || right.manifest.authorityGeneration - left.manifest.authorityGeneration);
}

type BackupOrder = Pick<CheckedShutdownBackup["manifest"], "createdAt" | "authorityGeneration">;

function isProvenNewer(candidate: BackupOrder, older: BackupOrder): boolean {
  const time = Date.parse(candidate.createdAt) - Date.parse(older.createdAt);
  const generation = candidate.authorityGeneration - older.authorityGeneration;
  return time >= 0 && generation >= 0 && (time > 0 || generation > 0);
}

function hasThreeNewerBackups(checked: readonly CheckedShutdownBackup[], older: BackupOrder): boolean {
  return checked.filter(value => isProvenNewer(value.manifest, older)).length >= 3;
}

async function retirementMembers(backupPath: string, manifest: AuthorityBackupManifest, known: readonly CheckedShutdownBackup[]) {
  const members: CheckedShutdownBackup["files"] = [];
  if (manifest.logFiles !== undefined) {
    for (const name of LOG_DATABASE_NAMES) {
      const companion = `${backupPath}.${name}.db`;
      if (fileStatus(companion, true) === undefined) continue;
      members.push(inventoryFileIdentity(companion));
      await verifyBackupLogFile(companion, manifest.logFiles[name]);
    }
  }
  if (fileStatus(backupPath, true) !== undefined) {
    const before = inventoryFileIdentity(backupPath);
    if (before.directory) throw new Error("shutdown-backup-retirement-unsafe");
    const listed = known.find(value => value.backupPath === backupPath && canonicalJsonStringify(value.manifest) === canonicalJsonStringify(manifest));
    if (listed === undefined || canonicalJsonStringify(listed.files[1]) !== canonicalJsonStringify(before)) await verifyBackupBytesAtPath(backupPath, manifest);
    members.push(before);
  }
  return members;
}

function assertWindowsMembers(backupPath: string, members: CheckedShutdownBackup["files"]) {
  assertFilesUnchanged(members);
  for (const path of [backupPath, ...backupLogPaths(backupPath)]) {
    assertWindowsBackupSelfContained(path);
    if (!members.some(member => member.path === path) && fileStatus(path, true) !== undefined) throw new Error("shutdown-backup-retirement-changed");
  }
}

function assertRetirementCopies(keepers: readonly CheckedShutdownBackup[], backupPath?: string, members: CheckedShutdownBackup["files"] = []) {
  if (process.platform !== "win32") return;
  for (const keeper of keepers) {
    requireCompletedBackup(keeper.manifestPath);
    assertWindowsMembers(keeper.backupPath, keeper.files);
  }
  if (backupPath !== undefined) assertWindowsMembers(backupPath, members);
}

function retirementManifest(admission: RuntimeAdmission, path: string, current: CheckedShutdownBackup[]) {
  const file = readPrivateFile(path, { label: "lock", maxBytes: 64_000 });
  if (file === undefined) throw new Error("shutdown-backup-retirement-missing");
  const manifest = AuthorityBackupManifestSchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
  const binding = admission.profileBinding;
  if (basename(path) !== `${manifest.backupFileName}.manifest.json${Retiring}` || manifest.installationId !== binding.installationId
    || manifest.profileId !== binding.profileId || manifest.sourceDatabaseIdentity !== AuthorityDatabase.stopped.sourceDatabaseIdentity(admission.upgrade.authorityBackupExpectedSource())
    || !hasThreeNewerBackups(current, manifest)) throw new Error("shutdown-backup-retirement-unproved");
  return { file, manifest };
}

export async function resumeShutdownBackupRetirement(input: RuntimeAdmission, _clock: Clock, known: readonly CheckedShutdownBackup[] = []): Promise<void> {
  const admission = requireRuntimeAdmission(input), directory = join(admission.stateRoot, "backups", "authority");
  admission.upgrade.assertAuthorityBackupWrite(directory);
  const pending = retirementPaths(admission.stateRoot);
  if (pending.length !== 0) assertMaintenanceCustodyAvailable("backup-retirement");
  for (const path of pending) {
    const current = await shutdownBackups(admission, known);
    const { file, manifest } = retirementManifest(admission, path, current);
    const backupPath = join(directory, manifest.backupFileName);
    const members = await retirementMembers(backupPath, manifest, known);
    verifyWindowsBackup();
    assertFilesUnchanged(members);
    for (const [index, member] of members.entries()) {
      checkRetirementFile(path, file, current);
      assertFilesUnchanged([member]);
      admission.upgrade.assertAuthorityBackupWrite(directory);
      assertRetirementCopies(current, backupPath, members.slice(index));
      removeBackupEntry(member.path, member);
      fsyncPath(directory);
    }
    checkRetirementFile(path, file, current);
    admission.upgrade.assertAuthorityBackupWrite(directory);
    assertRetirementCopies(current, backupPath);
    removeBackupEntry(path, file.identity);
    fsyncPath(directory);
  }
}

export async function retainCleanShutdownBackups(input: RuntimeAdmission, clock: Clock, fresh: VerifiedBackup): Promise<void> {
  const admission = requireRuntimeAdmission(input), directory = join(admission.stateRoot, "backups", "authority");
  admission.upgrade.assertAuthorityBackupWrite(directory);
  await resumeShutdownBackupRetirement(admission, clock);
  assertMaintenanceCustodyAvailable("backup-retirement");
  const checked = await shutdownBackups(admission);
  const verified = checked.find(value => value.manifestPath === fresh.manifestPath && value.backupPath === fresh.backupPath);
  if (verified === undefined || canonicalJsonStringify(verified.manifest) !== canonicalJsonStringify(fresh.manifest)
    || checked.some(value => value.manifest.authorityGeneration > fresh.manifest.authorityGeneration
      && isProvenNewer(value.manifest, fresh.manifest))) throw new Error("shutdown-backup-retention-unproved");
  let remaining = checked;
  for (const previous of checked) {
    if (!isProvenNewer(verified.manifest, previous.manifest) || !hasThreeNewerBackups(remaining, previous.manifest)) continue;
    const target = `${previous.manifestPath}${Retiring}`;
    if (existsSync(target)) throw new Error("shutdown-backup-retirement-busy");
    verifyWindowsBackup();
    if (process.platform !== "win32") assertFilesUnchanged(previous.files);
    admission.upgrade.assertAuthorityBackupWrite(directory);
    assertRetirementCopies(remaining);
    if (process.platform === "win32") publishWindowsPrivateFile(previous.manifestPath, target);
    else renameSync(previous.manifestPath, target);
    fsyncPath(directory);
    await resumeShutdownBackupRetirement(admission, clock, checked);
    if (process.platform === "win32") remaining = remaining.filter(value => value !== previous);
  }
}

function checkRetirementFile(path: string, file: ReturnType<typeof retirementManifest>["file"], current: CheckedShutdownBackup[]) {
  requireCompletedBackup(path);
  if (process.platform !== "win32") for (const keeper of current) assertFilesUnchanged(keeper.files);
  const observed = readPrivateFile(path, { label: "lock", maxBytes: 64_000 });
  if (observed === undefined || !observed.bytes.equals(file.bytes)
    || observed.identity.device !== file.identity.device || observed.identity.inode !== file.identity.inode) throw new Error("shutdown-backup-retirement-changed");
}
