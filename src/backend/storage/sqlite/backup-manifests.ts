import { createHash } from "node:crypto";
import { close, createReadStream, open, read } from "node:fs";
import { pipeline } from "node:stream/promises";
import { retainAuthoritySourceClosure } from "../source-closure.js";
import { basename, dirname, join, resolve } from "node:path";
import type { RuntimeAdmission } from "../admission/admission.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import { readPrivateFile } from "../configuration/credential-safe-file.js";
import { LOG_DATABASE_NAMES } from "../events/log-mutations.js";
import { fileStatus, privateFileNumber } from "../file-identity.js";
import { privatePathRejects } from "../private-path.js";
import type { BackupCopyInspection } from "./backup-inspection.js";
import { authoritySourceDatabaseIdentity, type AuthorityBackupExpectedSource } from "./database-identity.js";
import { LOG_DATABASE_CUTOVER_VERSION } from "./migrations.js";
import { StoppedAuthorityBackupManifestSchema, type AuthorityBackupManifest, type StoppedAuthorityBackupManifest } from "./recovery-contracts.js";

export const sqliteCompanions = ["-wal", "-shm", "-journal"] as const;

export function assertWindowsBackupSelfContained(path: string): void {
  if (process.platform === "win32" && sqliteCompanions.some(suffix => fileStatus(path + suffix, true) !== undefined)) {
    throw new Error("windows-backup-stage-changed");
  }
}

export function backupManifestToken(path: string) {
  return /^authority-g\d+-\d+-([a-f0-9-]{36})(?:\.shutdown)?\.sqlite\.manifest\.json(?:\.retiring)?$/iu.exec(basename(path))?.[1].toLowerCase();
}

export function backupCounts(path: string): boolean {
  if (process.platform !== "win32") return true;
  const token = backupManifestToken(path);
  return !token || fileStatus(join(dirname(path), ".authority-" + token + ".attempt"), true) === undefined;
}

class WindowsBackupPendingError extends Error {
  override readonly name = "WindowsBackupPendingError";
}

export function requireCompletedBackup(path: string) {
  if (!backupCounts(path)) throw new WindowsBackupPendingError("windows-backup-pending");
}

export function publishedBackup<T extends { backupFileName: string }>(path: string, manifest: T): T {
  if (process.platform !== "win32") return manifest;
  const expected = manifest.backupFileName + ".manifest.json";
  const token = backupManifestToken(expected);
  if (token ? basename(path) !== expected : /\.shutdown\.sqlite$/iu.test(manifest.backupFileName)) {
    throw new WindowsBackupPendingError("windows-backup-pending");
  }
  requireCompletedBackup(path);
  return manifest;
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  if (process.platform !== "win32") {
    await pipeline(createReadStream(path), hash);
    return hash.digest("hex");
  }
  let failure: { descriptor: number; error: Error } | undefined;
  const closeStream = (descriptor: number, done: (error: Error | null) => void) => {
    close(descriptor, error => {
      if (error) failure = { descriptor, error };
      done(error);
    });
  };
  const stream = createReadStream(path, { fs: { open, read, close: closeStream } });
  const closed = new Promise<void>(resolve => { stream.once("close", resolve); });
  let primary: { error: unknown } | undefined;
  try { await pipeline(stream, hash); }
  catch (error) { primary = { error }; }
  await closed;
  if (failure) {
    const errors = primary && primary.error !== failure.error ? [primary.error, failure.error] : [failure.error];
    throw retainAuthoritySourceClosure(errors, { descriptor: { descriptor: failure.descriptor } });
  }
  if (primary) throw primary.error;
  return hash.digest("hex");
}

export function expectedBackupLogs(manifest: Pick<AuthorityBackupManifest, "schemaVersion" | "logFiles">) {
  if (manifest.logFiles === undefined && manifest.schemaVersion >= LOG_DATABASE_CUTOVER_VERSION) throw new Error("backup-log-files-required");
  return manifest.logFiles;
}

export function parseCurrentBackupManifest(value: unknown): AuthorityBackupManifest {
  const manifest = StoppedAuthorityBackupManifestSchema.parse(value);
  if (manifest.manifestVersion !== 4) throw new Error("backup-profile-binding-required");
  expectedBackupLogs(manifest);
  return manifest;
}

export function assertExpectedBackupSource(expected: AuthorityBackupExpectedSource,
  observed: Pick<StoppedAuthorityBackupManifest, "schemaVersion" | "installationId" | "profileId" | "authorityContentFingerprint">): void {
  if (expected.kind === "profile") {
    if (observed.installationId !== expected.binding.installationId || observed.profileId !== expected.binding.profileId) {
      throw new Error("backup-profile-binding-mismatch");
    }
  } else if (observed.schemaVersion !== expected.schemaVersion || observed.installationId !== undefined
    || observed.profileId !== undefined || observed.authorityContentFingerprint !== expected.authorityContentFingerprint) {
    throw new Error("backup-predecessor-source-mismatch");
  }
}

function backupMembers(backupPath: string, manifest: AuthorityBackupManifest) {
  const logs = expectedBackupLogs(manifest);
  return [{ path: backupPath, byteSize: manifest.byteSize, rule: "private" as const },
    ...(logs === undefined ? [] : LOG_DATABASE_NAMES.map(name => ({ path: `${backupPath}.${name}.db`, byteSize: logs[name].byteSize, rule: "owner" as const })))];
}

export function readStoppedBackupMembership(admissionInput: RuntimeAdmission, manifestPathInput: string) {
  const admission = requireRuntimeAdmission(admissionInput), manifestPath = resolve(manifestPathInput);
  admission.checks.assertReadOnlyAuthorityDatabase(join(admission.stateRoot, "state.db"));
  admission.checks.assertStateRoot(manifestPath);
  const file = readPrivateFile(manifestPath, { label: "lock", maxBytes: 64_000 });
  if (file === undefined) throw new Error("profile-maintenance-backup-manifest-required");
  const manifest = parseCurrentBackupManifest(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
  publishedBackup(manifestPath, manifest);
  const expected = admission.upgrade.authorityBackupExpectedSource();
  assertExpectedBackupSource(expected, manifest);
  if (manifest.sourceDatabaseIdentity !== authoritySourceDatabaseIdentity(expected)) throw new Error("profile-maintenance-backup-source-mismatch");
  const backupPath = join(dirname(manifestPath), manifest.backupFileName), members = backupMembers(backupPath, manifest);
  for (const { path, byteSize, rule } of members) {
    admission.checks.assertStateRoot(path);
    const status = fileStatus(path, true);
    if (status === undefined || !status.isFile() || privateFileNumber(status.nlink) !== 1 || privatePathRejects(path, status, rule)
      || privateFileNumber(status.size) !== byteSize
      || (rule === "owner" && sqliteCompanions.some(suffix => fileStatus(path + suffix, true) !== undefined))) throw new Error("profile-maintenance-backup-identity-invalid");
  }
  assertWindowsBackupSelfContained(backupPath);
  return Object.freeze({ manifestPath, backupPath, manifest, files: members.map(member => member.path) });
}

export const backupLogPaths = (backupPath: string) => LOG_DATABASE_NAMES.map(name => `${backupPath}.${name}.db`);

export function assertBackupInspection(manifest: StoppedAuthorityBackupManifest, inspection: BackupCopyInspection,
  expected: AuthorityBackupExpectedSource): void {
  assertExpectedBackupSource(expected, manifest);
  assertExpectedBackupSource(expected, inspection);
  for (const field of ["applicationId", "schemaVersion", "installationId", "profileId", "pageCount", "authorityGeneration", "authorityContentFingerprint"] as const) {
    if (inspection[field] !== manifest[field]) {
      throw new Error(`backup-manifest-field-mismatch: ${manifest.backupFileName} ${field}`);
    }
  }
}
