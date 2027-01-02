import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isOpenableAuthoritySchemaVersion } from "../../../models/config/authority-schema-versions.js";
import type { ProfileDatabaseBinding } from "../../../models/profiles/profile.js";
import { readPrivateFile } from "../configuration/credential-safe-file.js";
import { fileStatus } from "../file-identity.js";
import { privatePathRejects } from "../private-path.js";
import { hasUnprovedSourceClosure } from "../source-closure.js";
import { readIntPragma } from "../sqlite/authority-connection.js";
import { inspectNativeBackupCopy, inspectNativeAuthority } from "../sqlite/authority-inspection.js";
import { assertSnapshotBytes } from "../sqlite/backup-inspection.js";
import { assertExpectedBackupSource, parseCurrentBackupManifest, sqliteCompanions } from "../sqlite/backup-manifests.js";
import { authoritySourceDatabaseIdentity } from "../sqlite/database-identity.js";
import { withReadonlyAuthoritySnapshot } from "../sqlite/readonly-authority-snapshot.js";

export class ShutdownBackupRequired extends AggregateError {
  constructor(errors: unknown[]) {
    super(errors, "release-matching-shutdown-backup-required");
  }
}

type Source = ReturnType<typeof inspectNativeAuthority>;

function verifyShutdownBackup(directory: string, name: string, binding: ProfileDatabaseBinding, source: Source): void {
  const file = readPrivateFile(join(directory, name), { label: "lock", maxBytes: 64_000 });
  if (!file) throw new Error("release-backup-manifest-missing");
  const manifest = parseCurrentBackupManifest(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
  const expected = { kind: "profile" as const, binding };
  assertExpectedBackupSource(expected, manifest);
  if (name !== manifest.backupFileName + ".manifest.json" || manifest.schemaVersion !== 30 || manifest.logFiles !== undefined
    || manifest.sourceDatabaseIdentity !== authoritySourceDatabaseIdentity(expected)) throw new Error("release-backup-source-mismatch");
  if (manifest.authorityGeneration !== source.authorityGeneration) throw new Error("release-backup-generation-mismatch");
  const path = join(directory, manifest.backupFileName);
  const stat = fileStatus(path);
  if (!stat.isFile() || BigInt(stat.nlink) !== 1n || BigInt(stat.size) !== BigInt(manifest.byteSize) || privatePathRejects(path, stat, "private")
    || sqliteCompanions.some(suffix => fileStatus(path + suffix, true) !== undefined)) throw new Error("release-backup-file-unsafe");
  withReadonlyAuthoritySnapshot(path, database => {
    assertSnapshotBytes(path, manifest);
    const copy = inspectNativeBackupCopy(database, 30);
    assertExpectedBackupSource(expected, copy);
    if (copy.pageCount !== manifest.pageCount || copy.authorityGeneration !== source.authorityGeneration
      || copy.authorityContentFingerprint !== source.authorityContentFingerprint) throw new Error("release-backup-content-mismatch");
  });
}

function requireShutdownBackup(directory: string, binding: ProfileDatabaseBinding, source: Source): void {
  const errors: unknown[] = [];
  const names = fileStatus(directory, true) ? readdirSync(directory) : [];
  for (const name of names) {
    if (!name.endsWith(".shutdown.sqlite.manifest.json")) continue;
    try { return verifyShutdownBackup(directory, name, binding, source); }
    catch (error) {
      if (hasUnprovedSourceClosure(error)) throw error;
      errors.push(error);
    }
  }
  throw new ShutdownBackupRequired(errors);
}

export function inspectReleaseStore(database: DatabaseSync, binding: ProfileDatabaseBinding, backupDirectory?: string) {
  const version = readIntPragma(database, "user_version");
  if (!isOpenableAuthoritySchemaVersion(version)) throw new Error("runtime-control: release-authority-schema-unsupported");
  const inspection = inspectNativeAuthority(database, version);
  if (inspection.installationId !== binding.installationId || inspection.profileId !== binding.profileId) {
    throw new Error("runtime-control: release-authority-membership-mismatch");
  }
  if (backupDirectory !== undefined) {
    if (version !== 30) throw new Error("authority-backup-upgrade-source-schema-mismatch");
    requireShutdownBackup(backupDirectory, binding, inspection);
  }
  return inspection;
}
