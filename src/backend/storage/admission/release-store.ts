import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { ProfileDatabaseBinding } from "../../../models/profiles/profile.js";
import { readPrivateFile } from "../configuration/credential-safe-file.js";
import { fileStatus } from "../file-identity.js";
import { privatePathRejects } from "../private-path.js";
import { hasUnprovedSourceClosure } from "../source-closure.js";
import { inspectReleaseShutdownBackup } from "../sqlite/backup-inspection.js";
import { assertExpectedBackupSource, parseCurrentBackupManifest, sqliteCompanions } from "../sqlite/backup-manifests.js";
import { authoritySourceDatabaseIdentity } from "../sqlite/database-identity.js";

export class ShutdownBackupRequired extends AggregateError {
  constructor(errors: unknown[]) {
    super(errors, "release-matching-shutdown-backup-required");
  }
}

type Source = Readonly<{ authorityGeneration: number; authorityContentFingerprint: string }>;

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
  const copy = inspectReleaseShutdownBackup(path, manifest);
  assertExpectedBackupSource(expected, copy);
  if (copy.pageCount !== manifest.pageCount || copy.authorityGeneration !== source.authorityGeneration
    || copy.authorityContentFingerprint !== source.authorityContentFingerprint) throw new Error("release-backup-content-mismatch");
}

export function requireShutdownBackup(directory: string, binding: ProfileDatabaseBinding, source: Source): void {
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
