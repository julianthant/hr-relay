import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { digestPrivateAuthorityFile, fileIdentityObservation, noSymlinkAncestry, readPrivateFile, type DirectoryIdentity } from "../../configuration/credential-safe-file.js";
import { LOG_DATABASE_NAMES } from "../../events/log-mutations.js";
import { fileStatus, privateFileNumber } from "../../file-identity.js";
import { privatePathRejects } from "../../private-path.js";
import { AuthorityBackupManifestSchema, type AuthorityBackupManifest } from "../../sqlite/recovery-contracts.js";
import { assertNoSymlinkComponents, lstatMaybe } from "../process-root.js";
import { fail, privateDirectory, readProfileEvidence } from "./control-files.js";
import { CONTROL_UPGRADE_RECEIPT_MAX_BYTES, ControlUpgradeBackupsSchema, RetainedControlUpgradeEntrySchema, type ControlUpgradeFileSchema, type StoppedControlUpgradeReceipt } from "./control-upgrade-receipt.js";
import type { InstallationLocator } from "./locator-records.js";
import { profileRegistryStatWitness } from "./registry-file-witness.js";

export function controlUpgradeFile(path: string, maxBytes = 1_048_576) {
  assertNoSymlinkComponents(path);
  const file = readPrivateFile(path, { label: "lock", maxBytes });
  if (file === undefined) fail("profile-control-upgrade-evidence-missing");
  return { ...fileIdentityObservation(file.identity, { preserveSafeNumbers: true }), digest: createHash("sha256").update(file.bytes).digest("hex") };
}

export function controlUpgradeBackupFiles(directory: string, manifest: AuthorityBackupManifest, reason: string) {
  const name = manifest.backupFileName, manifestName = `${name}.manifest.json`;
  const logs = manifest.logFiles;
  const databases = new Map<string, Pick<AuthorityBackupManifest, "byteSize" | "sha256">>([[name, manifest],
    ...(logs === undefined ? [] : LOG_DATABASE_NAMES.map(kind => [`${name}.${kind}.db`, logs[kind]] as const))]);
  const names = readdirSync(directory).sort();
  if (names.length !== databases.size + 1 || !names.includes(manifestName) || names.some(member => member !== manifestName && !databases.has(member))
    || manifest.byteSize > 512 * 1024 * 1024) fail(reason);
  return names.map(member => {
    const path = join(directory, member);
    if (member === manifestName) return { name: member, file: controlUpgradeFile(path, 64_000) };
    const expected = databases.get(member);
    const file = digestPrivateAuthorityFile(path);
    if (expected === undefined || file === undefined || privatePathRejects(path, file.stat, "file-0600")
      || privateFileNumber(file.stat.size) !== expected.byteSize || file.digest !== expected.sha256) fail(reason);
    return { name: member, file: { ...fileIdentityObservation(file.identity, { preserveSafeNumbers: true }), digest: file.digest } };
  });
}

export function retainedControlUpgradeEntry(directory: string, name: string, installationId: string): z.infer<typeof RetainedControlUpgradeEntrySchema> {
  const path = join(directory, name);
  assertNoSymlinkComponents(path);
  const metadata = fileStatus(path);
  if (metadata.isFile()) {
    const maxBytes = name.endsWith(".receipt.json") && z.uuid().safeParse(name.slice(0, -13)).success
      ? CONTROL_UPGRADE_RECEIPT_MAX_BYTES : 16 * 1024 * 1024;
    return RetainedControlUpgradeEntrySchema.parse({ kind: "file", name, file: controlUpgradeFile(path, maxBytes) });
  }
  if (!metadata.isDirectory() || !/^[0-9a-f-]{36}\.[0-9a-f-]{36}\.authority$/u.test(name)) fail("profile-control-upgrade-retained-backup-membership");
  const [operationId, profileId] = z.tuple([z.uuid(), z.uuid(), z.literal("authority")]).parse(name.split("."));
  privateDirectory(path);
  const names = readdirSync(path).sort();
  const manifestName = names.find(value => /^authority-g\d+-\d+-[0-9a-f-]{36}\.sqlite\.manifest\.json$/u.test(value));
  if (manifestName === undefined) fail("profile-control-upgrade-retained-backup-membership");
  const manifest = readProfileEvidence(join(path, manifestName), AuthorityBackupManifestSchema);
  if (manifest.installationId !== installationId || manifest.profileId !== profileId
    || `${manifest.backupFileName}.manifest.json` !== manifestName) fail("profile-control-upgrade-retained-backup-changed");
  const files = controlUpgradeBackupFiles(path, manifest, "profile-control-upgrade-retained-backup-changed");
  assertRetainedBackupReceipt({ directory, operationId, installationId, profileId, name, manifestName, manifest, files });
  return RetainedControlUpgradeEntrySchema.parse({ kind: "authority-directory", name, ...fileIdentityObservation({ device: metadata.dev, inode: metadata.ino }, { preserveSafeNumbers: true }),
    files });
}

function assertRetainedBackupReceipt({ directory, operationId, installationId, profileId, name, manifestName, manifest, files }: Readonly<{
  directory: string; operationId: string; installationId: string; profileId: string; name: string;
  manifestName: string; manifest: AuthorityBackupManifest; files: ReturnType<typeof controlUpgradeBackupFiles>;
}>): void {
  const receiptPath = join(directory, `${operationId}.receipt.json`);
  assertNoSymlinkComponents(receiptPath);
  const file = readPrivateFile(receiptPath, { label: "lock", maxBytes: CONTROL_UPGRADE_RECEIPT_MAX_BYTES });
  if (file === undefined) fail("profile-control-upgrade-retained-backup-membership");
  const receipt = z.looseObject({ schemaVersion: z.literal(2), phase: z.literal("publishing"), operationId: z.uuid(),
    installationId: z.uuid(), backups: ControlUpgradeBackupsSchema }).parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
  const matching = receipt.backups.filter(row => row.profileId === profileId && row.directory === name);
  const verified = matching.length === 1 ? matching[0]?.verifiedBackup : undefined;
  if (receipt.operationId !== operationId || receipt.installationId !== installationId || verified === undefined
    || verified.manifestSha256 !== files.find(member => member.name === manifestName)?.file.digest
    || canonicalJsonStringify(verified.manifest) !== canonicalJsonStringify(manifest)) fail("profile-control-upgrade-retained-backup-membership");
}

export function sameControlUpgradeFile(path: string, expected: z.infer<typeof ControlUpgradeFileSchema>, maxBytes = 1_048_576): boolean {
  return lstatMaybe(path) !== undefined && canonicalJsonStringify(controlUpgradeFile(path, maxBytes)) === canonicalJsonStringify(expected);
}

export function assertControlUpgradeBackupRow(backupDirectory: string, receipt: StoppedControlUpgradeReceipt,
  row: StoppedControlUpgradeReceipt["backups"][number]): void {
  if (row.directory !== `${receipt.operationId}.${row.profileId}.authority` || !receipt.document.profiles.some(profile => profile.profileId === row.profileId)) fail("profile-control-upgrade-backup-membership");
  const directory = join(backupDirectory, row.directory);
  if (row.verifiedBackup !== undefined && lstatMaybe(directory) === undefined) fail("profile-control-upgrade-backup-changed");
  if (lstatMaybe(directory) !== undefined) {
    assertNoSymlinkComponents(directory); privateDirectory(directory);
    if (row.verifiedBackup !== undefined) {
      const { manifest, manifestSha256 } = row.verifiedBackup;
      const files = controlUpgradeBackupFiles(directory, manifest, "profile-control-upgrade-backup-changed");
      if (files.find(file => file.name === `${manifest.backupFileName}.manifest.json`)?.file.digest !== manifestSha256) fail("profile-control-upgrade-backup-changed");
    }
  }
}

export function createRetainedControlEvidence(backupDirectory: string, locator: InstallationLocator) {
  const retainedAncestry = new Map<string, DirectoryIdentity>();
  const retainedProofs = new Map<string, { paths: readonly string[]; witness: string; entry: z.infer<typeof RetainedControlUpgradeEntrySchema> }>();
  function read(name: string): z.infer<typeof RetainedControlUpgradeEntrySchema> {
    if (!noSymlinkAncestry(backupDirectory, retainedAncestry)) fail("profile-control-upgrade-retained-changed");
    const cached = retainedProofs.get(name);
    if (cached !== undefined) {
      if (profileRegistryStatWitness(backupDirectory, locator, cached.paths) !== cached.witness) fail("profile-control-upgrade-retained-changed");
      return cached.entry;
    }
    const path = join(backupDirectory, name), paths = [backupDirectory, path];
    if (lstatSync(path).isDirectory()) {
      const [operationId] = z.tuple([z.uuid(), z.uuid(), z.literal("authority")]).parse(name.split("."));
      paths.push(...readdirSync(path).sort().map(member => join(path, member)), join(backupDirectory, `${operationId}.receipt.json`));
    }
    const witness = profileRegistryStatWitness(backupDirectory, locator, paths);
    const entry = retainedControlUpgradeEntry(backupDirectory, name, locator.installationId);
    if (profileRegistryStatWitness(backupDirectory, locator, paths) !== witness) fail("profile-control-upgrade-retained-changed");
    retainedProofs.set(name, { paths, witness, entry });
    return entry;
  }
  return {
    read,
    invalidate() { retainedProofs.clear(); },
    release() { retainedProofs.clear(); retainedAncestry.clear(); },
  };
}
