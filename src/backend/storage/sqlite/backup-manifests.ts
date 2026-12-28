import { dirname, join, resolve } from "node:path";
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
