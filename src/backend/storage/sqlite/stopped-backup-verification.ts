import { createHash } from "node:crypto";
import { closeSync, constants, openSync, readSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { RuntimeAdmission } from "../admission/admission.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import { readPrivateFile } from "../configuration/credential-safe-file.js";
import { descriptorStatus, fileStatus, privateFileNumber } from "../file-identity.js";
import { privatePathRejects } from "../private-path.js";
import { AuthoritySourceClosureUnprovedError, retainAuthoritySourceClosure } from "../source-closure.js";
import { assertBackupLogFiles, inspectVerifiedBackupCopyReadOnly } from "./backup-inspection.js";
import {
  assertBackupInspection, assertExpectedBackupSource, assertWindowsBackupSelfContained,
  backupLogPaths, expectedBackupLogs, parseCurrentBackupManifest, publishedBackup,
} from "./backup-manifests.js";
import { authoritySourceDatabaseIdentity, type AuthorityBackupExpectedSource } from "./database-identity.js";
import { createReadonlyAuthoritySnapshot } from "./readonly-authority-snapshot.js";
import { UnboundPredecessorBackupManifestSchema, type StoppedAuthorityBackupManifest } from "./recovery-contracts.js";

export type VerifiedBackup = Readonly<{
  manifestPath: string;
  backupPath: string;
  manifest: StoppedAuthorityBackupManifest;
}>;

function checkedBackupStatus(backupPath: string, manifest: StoppedAuthorityBackupManifest) {
  const before = fileStatus(backupPath);
  if (!before.isFile() || before.isSymbolicLink() || privateFileNumber(before.nlink) !== 1
    || privatePathRejects(backupPath, before, "private") || privateFileNumber(before.size) !== manifest.byteSize) {
    throw new Error("profile-maintenance-backup-identity-invalid");
  }
  return before;
}

function verifyDescriptor(backupPath: string, manifest: StoppedAuthorityBackupManifest, snapshot: ReturnType<typeof createReadonlyAuthoritySnapshot>) {
  const before = checkedBackupStatus(backupPath, manifest);
  const descriptor = openSync(backupPath, constants.O_RDONLY | constants.O_NOFOLLOW), hash = createHash("sha256");
  let descriptorIdentity = before;
  let descriptorFailure: { error: unknown } | undefined;
  try {
    const opened = descriptorStatus(descriptor);
    descriptorIdentity = opened;
    if (opened.dev !== before.dev || opened.ino !== before.ino) throw new Error("profile-maintenance-backup-changed");
    const chunk = Buffer.alloc(64 * 1024);
    let count = 0;
    for (;;) {
      const size = readSync(descriptor, chunk, 0, chunk.length, null);
      if (size === 0) break;
      count += size;
      if (count > manifest.byteSize) throw new Error("profile-maintenance-backup-size-invalid");
      hash.update(chunk.subarray(0, size));
    }
    if (count !== manifest.byteSize || hash.digest("hex") !== manifest.sha256) throw new Error("profile-maintenance-backup-digest-mismatch");
  } catch (error) { descriptorFailure = { error }; }
  try { closeSync(descriptor); }
  catch (error) {
    throw retainAuthoritySourceClosure(descriptorFailure === undefined ? [error] : [descriptorFailure.error, error],
      { snapshot, descriptor: { descriptor, identity: descriptorIdentity } });
  }
  if (descriptorFailure !== undefined) throw descriptorFailure.error;
}

function inspectCopy(admission: RuntimeAdmission, backupPath: string, manifest: StoppedAuthorityBackupManifest) {
  const copy = admission.copies.verifiedReadOnlyCopy(backupPath, manifest.sha256);
  try { return inspectVerifiedBackupCopyReadOnly(copy, backupPath, manifest.schemaVersion); }
  finally { copy.release(); }
}

export function verifyStoppedBackupManifestAtPath(admissionInput: RuntimeAdmission, manifestPathInput: string): VerifiedBackup {
  const admission = requireRuntimeAdmission(admissionInput), manifestPath = resolve(manifestPathInput);
  admission.checks.assertReadOnlyAuthorityDatabase(join(admission.stateRoot, "state.db"));
  admission.checks.assertStateRoot(manifestPath);
  const expected = admission.upgrade.authorityBackupExpectedSource();
  const assertPath = (path: string) => admission.checks.assertStateRoot(path);
  const file = readPrivateFile(manifestPath, { label: "lock", maxBytes: 64_000 });
  if (file === undefined) throw new Error("profile-maintenance-backup-manifest-required");
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes));
  const manifest = expected.kind === "profile" ? parseCurrentBackupManifest(value) : UnboundPredecessorBackupManifestSchema.parse(value);
  publishedBackup(manifestPath, manifest);
  assertExpectedBackupSource(expected, manifest);
  if (expected.kind === "profile" && manifest.sourceDatabaseIdentity !== authoritySourceDatabaseIdentity(expected)) throw new Error("profile-maintenance-backup-source-mismatch");
  const backupPath = join(dirname(manifestPath), manifest.backupFileName);
  assertPath(backupPath);
  assertWindowsBackupSelfContained(backupPath);
  if (manifest.manifestVersion === 4) {
    if (manifest.logFiles !== undefined) backupLogPaths(backupPath).forEach(assertPath);
    assertBackupLogFiles(backupPath, expectedBackupLogs(manifest));
  }
  return verifySnapshot(admission, expected, { manifestPath, backupPath, manifest }, file);
}

function verifySnapshot(admission: RuntimeAdmission, expected: AuthorityBackupExpectedSource, backup: VerifiedBackup,
  file: NonNullable<ReturnType<typeof readPrivateFile>>): VerifiedBackup {
  const { backupPath, manifestPath, manifest } = backup;
  const snapshot = createReadonlyAuthoritySnapshot(backupPath);
  let result: VerifiedBackup | undefined;
  const failures: unknown[] = [];
  try {
    verifyDescriptor(backupPath, manifest, snapshot);
    snapshot.assertUnchanged();
    assertBackupInspection(manifest, inspectCopy(admission, backupPath, manifest), expected);
    snapshot.assertUnchanged();
    const after = readPrivateFile(manifestPath, { label: "lock", maxBytes: 64_000 });
    if (after === undefined || after.identity.device !== file.identity.device || after.identity.inode !== file.identity.inode
      || !after.bytes.equals(file.bytes)) throw new Error("profile-maintenance-backup-manifest-changed");
    result = Object.freeze(backup);
  } catch (error) { failures.push(error); }
  if (failures.some(error => error instanceof AuthoritySourceClosureUnprovedError)) throw retainAuthoritySourceClosure(failures, { snapshot });
  try { snapshot.assertUnchanged(); } catch (error) { failures.push(error); }
  try { snapshot.dispose(); }
  catch (error) { throw retainAuthoritySourceClosure([...failures, error], { snapshot }); }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "authority-backup-validation-failed", { cause: failures[0] });
  if (result === undefined) throw new Error("authority-backup-result-missing");
  assertWindowsBackupSelfContained(backupPath);
  return result;
}
