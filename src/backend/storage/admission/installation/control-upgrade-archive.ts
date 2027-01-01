import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { BrowserRootsSchema, StoppedBrowserRootsV1Schema, StoppedBrowserRootsV2Schema } from "../../browser-root-contract.js";
import { fileIdentityObservation, noSymlinkAncestry, readPrivateFile, type DirectoryIdentity } from "../../configuration/credential-safe-file.js";
import { fileStatus } from "../../file-identity.js";
import { hasUnprovedSourceClosure } from "../../source-closure.js";
import { expectedBackupLogs } from "../../sqlite/backup-manifests.js";
import { authoritySourceDatabaseIdentity } from "../../sqlite/database-identity.js";
import { AuthorityBackupManifestSchema } from "../../sqlite/recovery-contracts.js";
import { fail, privateDirectory } from "./control-files.js";
import { controlUpgradeBackupFiles } from "./control-upgrade-files.js";
import {
  CONTROL_UPGRADE_RECEIPT_MAX_BYTES, ControlUpgradeBackupsSchema, ControlUpgradeCommonSchema, ControlUpgradeFileSchema,
  RetainedControlUpgradeEntrySchema, StoppedControlUpgradeReceiptSchema,
} from "./control-upgrade-receipt.js";
import { publishedBrowserJson } from "./control-upgrade-browser-json.js";
import {
  ProfileContinuitySchema, seededTimekeeperInitials, securityKeyOnlyRegistry, StoppedProfileContinuitySchema,
  StoppedProfileRegistryDocumentSchema, StoppedProfileRegistryDocumentV3Schema, StoppedProfileRegistryDocumentV4Schema,
  StoppedRestoreProfileContinuitySchema,
} from "./profile-control-formats.js";
const retainedFile = RetainedControlUpgradeEntrySchema.options[0];
const [physicalContinuity, physicalContinuityWithRestores, logicalContinuity, canonicalContinuity] = StoppedProfileContinuitySchema.options;
const numericFileIdentity = z.number().int().safe().nonnegative();
const legacyRetainedFile = retainedFile.omit({ kind: true }).extend({
  file: ControlUpgradeFileSchema.extend({ device: numericFileIdentity, inode: numericFileIdentity }),
});
const publishing = StoppedControlUpgradeReceiptSchema.options[0].options[2];
const firstReceipt = ControlUpgradeCommonSchema.pick({
  operationId: true, installationId: true, priorControl: true, priorMarker: true,
  controlBackup: true, markerBackup: true, controlStage: true, markerStage: true, sourceEvidence: true,
}).extend({
  schemaVersion: z.literal(1),
  prior: StoppedProfileContinuitySchema.options[0],
  current: StoppedProfileContinuitySchema.options[1],
});
const registryReceipt = ControlUpgradeCommonSchema.omit({ browsers: true }).extend({
  schemaVersion: z.literal(2), document: StoppedProfileRegistryDocumentV3Schema,
  retained: z.array(retainedFile.omit({ kind: true })),
});
const registryOnlyReceipt = registryReceipt.extend({
  prior: z.union([StoppedProfileContinuitySchema.options[0], StoppedProfileContinuitySchema.options[1]]),
  priorDocument: StoppedProfileRegistryDocumentSchema.options[0],
  current: StoppedProfileContinuitySchema.options[2],
});
const ArchivedReceiptSchema = z.union([
  StoppedControlUpgradeReceiptSchema,
  publishing.extend({
    browsers: z.union([BrowserRootsSchema, StoppedBrowserRootsV1Schema, StoppedBrowserRootsV2Schema]),
    document: z.union([StoppedProfileRegistryDocumentV3Schema, StoppedProfileRegistryDocumentV4Schema]),
    current: z.union([StoppedRestoreProfileContinuitySchema, ProfileContinuitySchema]),
  }),
  registryOnlyReceipt,
  registryReceipt.extend({
    phase: z.literal("publishing"),
    credentials: publishing.shape.credentials,
    backups: ControlUpgradeBackupsSchema,
    prior: z.union([physicalContinuity, physicalContinuityWithRestores, logicalContinuity]),
    current: canonicalContinuity,
    retained: z.array(legacyRetainedFile),
  }),
  firstReceipt,
]);

type PublishingReceipt = Extract<z.infer<typeof ArchivedReceiptSchema>, { phase: "publishing" }>;
type Receipt = PublishingReceipt | z.infer<typeof registryOnlyReceipt>;
type Entry = z.infer<typeof RetainedControlUpgradeEntrySchema>;
type Inventory = Map<string, Entry>;
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const digest = (value: unknown) => sha256(canonicalJsonStringify(value));
const same = (left: unknown, right: unknown) => canonicalJsonStringify(left) === canonicalJsonStringify(right);
function refused(name: string, reason: string): never {
  fail(`profile-control-upgrade-archive-${reason}: ${JSON.stringify(name)}`);
}
function checked<T>(name: string, read: () => T): T {
  try { return read(); }
  catch (error) {
    if (hasUnprovedSourceClosure(error)) throw error;
    refused(name, "invalid");
  }
}
function readEvidence<T>(directory: string, name: string, schema: z.ZodType<T>, maxBytes: number) {
  const file = checked(name, () => readPrivateFile(join(directory, name), { label: "lock", maxBytes }));
  if (file === undefined) refused(name, "missing");
  return checked(name, () => {
    const value = schema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
    return { value, file: {
      ...fileIdentityObservation(file.identity, { preserveSafeNumbers: true }), digest: sha256(file.bytes),
    } };
  });
}
function observe(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return stat === undefined ? undefined : [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid,
    stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}
function checkNames(names: readonly string[]): string[] {
  const operations = new Set<string>();
  for (const name of names) {
    if (name.endsWith(".stage")) refused(name, "interrupted-stage");
    const [operationId, ...suffix] = name.split(".");
    if (operationId === undefined || !z.uuid().safeParse(operationId).success || !/^[0-9a-f-]{36}$/u.test(operationId)
      || !/^(?:receipt\.json|(?:registry|control|marker)\.before\.json|[0-9a-f-]{36}\.authority)$/u.test(suffix.join("."))) {
      refused(name, "unrecognized");
    }
    operations.add(operationId);
  }
  return [...operations];
}
function priorRevisionMatches({ prior, priorDocument }: Receipt): boolean {
  if (!("revision" in prior)) return priorDocument.schemaVersion === 2;
  return priorDocument.schemaVersion === 3 && prior.revision === priorDocument.revision;
}
function checkRegistry(receipt: Receipt, name: string, installationId: string): void {
  const { prior, current, priorDocument, document } = receipt;
  const base = StoppedProfileRegistryDocumentV3Schema.parse(priorDocument.schemaVersion === 3 ? priorDocument
    : { ...priorDocument, schemaVersion: 3, installationId, revision: 1 });
  const successor = checked(name, () => {
    if (document.schemaVersion === 3) return base;
    const initials = seededTimekeeperInitials(base);
    return document.schemaVersion === 4 ? initials : securityKeyOnlyRegistry(initials);
  });
  if (receipt.installationId !== installationId || prior.installationId !== installationId
    || current.installationId !== installationId || document.installationId !== installationId || base.installationId !== installationId) {
    refused(name, "foreign");
  }
  if (!priorRevisionMatches(receipt) || prior.generation !== priorDocument.sessionGeneration || prior.digest !== digest(priorDocument)
    || current.generation !== document.sessionGeneration || current.revision !== document.revision || current.digest !== digest(document)
    || !same(document, successor)) refused(name, "registry-mismatch");
}
const SourceBindingSchema = z.strictObject({
  prior: StoppedProfileContinuitySchema,
  profiles: z.array(z.looseObject({ profileId: z.uuid() })).max(10_000),
  verifiers: ControlUpgradeFileSchema,
  pepper: ControlUpgradeFileSchema,
});
function checkArchivedSource(receipt: Receipt | z.infer<typeof firstReceipt>, name: string, profiles: readonly string[]): void {
  const evidence = checked(name, () => SourceBindingSchema.parse(JSON.parse(receipt.sourceEvidence)));
  if (!same(receipt.prior, evidence.prior) || !same([...profiles].sort(), evidence.profiles.map(row => row.profileId).sort())) {
    refused(name, "source-mismatch");
  }
}
function checkFirstReceipt(receipt: z.infer<typeof firstReceipt>, name: string): void {
  const { prior, current, markerStage } = receipt;
  const profiles = prior.erasures.map(row => row.profileId);
  const duo = prior.schemaVersion === 2 ? prior.duo
    : profiles.map(profileId => ({ profileId, state: "never-initialized", revision: 0 }));
  const orderedDuo = (rows: readonly { profileId: string }[]) => [...rows].sort((left, right) => left.profileId.localeCompare(right.profileId));
  if (!same(current, { ...prior, schemaVersion: 3, completedRestores: [], duo: current.duo })
    || !same(orderedDuo(current.duo), orderedDuo(duo))
    || markerStage.digest !== sha256(JSON.stringify({ schemaVersion: 4 }))) refused(name, "publication-mismatch");
  checkArchivedSource(receipt, name, profiles);
}
const publishedMarkers = new Map([["2.3.4", 5], ["2.3.5", 6], ["3.3.6", 7], ["3.3.7", 8], ["3.4.7", 9], ["3.5.7", 10]]);
function publishedRegistryV5Json(document: Extract<Receipt["document"], { schemaVersion: 5 }>): string {
  const profiles = document.profiles.map(({
    profileId, registration, relayEmail, firstName, lastName, initials, timekeeperName, timekeeperInitials,
    createdAt, lastSignedInAt, credentialState, duoState, lifecycle, migratedFromLegacy,
  }) => ({
    profileId, registration, relayEmail, firstName, lastName, initials, timekeeperName, timekeeperInitials,
    createdAt, lastSignedInAt, credentialState, duoState, lifecycle, migratedFromLegacy,
  }));
  return JSON.stringify({ ...document, profiles });
}
function checkPublication(receipt: Receipt, name: string): void {
  const marker = publishedMarkers.get(`${receipt.schemaVersion}.${receipt.document.schemaVersion}.${receipt.current.schemaVersion}`);
  if (marker === undefined || receipt.markerStage.digest !== sha256(JSON.stringify({ schemaVersion: marker }))) {
    refused(name, "publication-mismatch");
  }
  if (receipt.schemaVersion === 2) return;
  const { browsers, browserStage, installationId, operationId, document } = receipt;
  if (document.schemaVersion === 5 && (receipt.registryStage.digest !== sha256(publishedRegistryV5Json(document))
    || receipt.controlStage.digest !== sha256(JSON.stringify(receipt.current)))) refused(name, "publication-mismatch");
  const profiles = new Set(document.profiles.map(row => row.profileId));
  if (browsers.installationId !== installationId || browsers.roots.some(row => row.native?.operationId !== operationId || !profiles.has(row.profileId))
    || browserStage.digest !== checked(name, () => sha256(publishedBrowserJson(browsers)))) refused(name, "browser-mismatch");
}
function checkPeople(receipt: PublishingReceipt, name: string): void {
  const profiles = receipt.document.profiles.map(row => row.profileId).sort();
  const credentials = receipt.prior.schemaVersion >= 5 ? [] : profiles;
  if (new Set(profiles).size !== profiles.length
    || !same(receipt.backups.map(row => row.profileId).sort(), profiles)
    || !same(receipt.credentials.map(row => row.profileId).sort(), credentials)) refused(name, "profile-membership");
  for (const { profileId, plan } of receipt.credentials) {
    const { operation } = plan;
    if (operation.operationId !== receipt.operationId || operation.installationId !== receipt.installationId
      || operation.profileId !== profileId || operation.head.profileId !== profileId
      || operation.head.installationId !== receipt.installationId || plan.digest !== digest(operation)) refused(name, "credential-plan-mismatch");
  }
}
function readBefore<T>(directory: string, name: string, schema: z.ZodType<T>, expected: { value: T; file: z.infer<typeof retainedFile>["file"]; digest: string }): Entry {
  const { value, file } = readEvidence(directory, name, schema, 1_048_576);
  if (!same(value, expected.value) || !same(file, expected.file) || file.digest !== expected.digest) refused(name, "before-mismatch");
  return retainedFile.parse({ kind: "file", name, file });
}
function readControlBeforeFiles(directory: string, receipt: Receipt | z.infer<typeof firstReceipt>): Entry[] {
  const { operationId, prior, controlBackup, markerBackup, priorControl, priorMarker } = receipt;
  const marker = { schemaVersion: prior.schemaVersion + 1 };
  return [
    readBefore(directory, `${operationId}.control.before.json`, StoppedProfileContinuitySchema,
      { value: prior, file: controlBackup, digest: priorControl.digest }),
    readBefore(directory, `${operationId}.marker.before.json`, z.strictObject({ schemaVersion: z.literal(marker.schemaVersion) }),
      { value: marker, file: markerBackup, digest: priorMarker.digest }),
  ];
}
type Observations = Map<string, ReturnType<typeof observe>>;
function readAuthority(directory: string, receipt: PublishingReceipt, row: PublishingReceipt["backups"][number], observed: Observations): Entry {
  const name = row.directory, verified = row.verifiedBackup;
  const binding = { installationId: receipt.installationId, profileId: row.profileId };
  if (name !== `${receipt.operationId}.${row.profileId}.authority` || verified === undefined
    || verified.manifest.installationId !== binding.installationId || verified.manifest.profileId !== binding.profileId
    || verified.manifest.sourceDatabaseIdentity !== authoritySourceDatabaseIdentity({ kind: "profile", binding })) refused(name, "authority-binding");
  const path = join(directory, name);
  if (!observed.has(name)) refused(name, "missing");
  checked(name, () => privateDirectory(path));
  const manifestName = `${verified.manifest.backupFileName}.manifest.json`;
  if (!/^authority-g\d+-\d+-[0-9a-f-]{36}\.sqlite\.manifest\.json$/u.test(manifestName)) refused(name, "manifest-name");
  for (const member of checked(name, () => readdirSync(path)).sort()) {
    const relative = `${name}/${member}`;
    if (/\.(?:stage|tmp)(?:-(?:wal|shm|journal))?$/u.test(member)) refused(relative, "interrupted-stage");
    observed.set(relative, checked(relative, () => observe(join(directory, relative))));
  }
  const { value: manifest, file } = readEvidence(path, manifestName, AuthorityBackupManifestSchema, 64_000);
  if (!same(manifest, verified.manifest) || file.digest !== verified.manifestSha256) refused(name, "manifest-mismatch");
  checked(name, () => expectedBackupLogs(manifest));
  const files = checked(name, () => controlUpgradeBackupFiles(path, manifest, "profile-control-upgrade-archive-authority-files"));
  if (!same(files.find(member => member.name === manifestName)?.file ?? null, file)) refused(name, "manifest-mismatch");
  const stat = fileStatus(path);
  return checked(name, () => RetainedControlUpgradeEntrySchema.parse({ kind: "authority-directory", name,
    ...fileIdentityObservation({ device: stat.dev, inode: stat.ino }, { preserveSafeNumbers: true }), files }));
}

function readGroup(directory: string, operationId: string, installationId: string, observed: Observations) {
  const name = `${operationId}.receipt.json`;
  const { value: receipt, file } = readEvidence(directory, name, ArchivedReceiptSchema, CONTROL_UPGRADE_RECEIPT_MAX_BYTES);
  if ("phase" in receipt && receipt.phase !== "publishing") refused(name, "incomplete");
  if (receipt.operationId !== operationId) refused(name, "operation-mismatch");
  if (receipt.installationId !== installationId) refused(name, "foreign");
  const entry = retainedFile.parse({ kind: "file", name, file });
  const entries = [entry, ...readControlBeforeFiles(directory, receipt)];
  if (receipt.schemaVersion === 1) {
    checkFirstReceipt(receipt, name);
    return { entries, retained: [], name, receipt };
  }
  checkRegistry(receipt, name, installationId);
  checkPublication(receipt, name);
  checkArchivedSource(receipt, name, receipt.document.profiles.map(row => row.profileId));
  const { priorDocument, registryBackup, priorRegistry } = receipt;
  entries.push(readBefore(directory, `${operationId}.registry.before.json`, StoppedProfileRegistryDocumentSchema,
    { value: priorDocument, file: registryBackup, digest: priorRegistry.digest }));
  if ("backups" in receipt) {
    checkPeople(receipt, name);
    for (const row of receipt.backups) entries.push(readAuthority(directory, receipt, row, observed));
  }
  const retained = receipt.retained.map(row => "kind" in row ? row : retainedFile.parse({ ...row, kind: "file" }));
  return { entries, retained, name, receipt };
}
function checkRetained(inventory: Inventory, { entries, retained, name }: ReturnType<typeof readGroup>): void {
  const names = new Set(entries.map(entry => entry.name));
  for (const entry of retained) {
    const actual = inventory.get(entry.name);
    if (names.has(entry.name) || actual === undefined || !same(actual, entry)) refused(name, "retained-mismatch");
    names.add(entry.name);
  }
}

function retainsProfile({ receipt, name }: ReturnType<typeof readGroup>, profileId: string): boolean {
  if (receipt.prior.installationId !== receipt.installationId) refused(name, "foreign");
  return [receipt.prior, receipt.current].some(control =>
    ("erasures" in control && control.erasures.some(row => row.profileId === profileId || row.credentialKey?.binding.profileId === profileId))
    || ("duo" in control && control.duo.some(row => row.profileId === profileId))
    || ("completedRestores" in control && control.completedRestores.some(row => row.profile.profileId === profileId)))
    || (receipt.schemaVersion !== 1 && [receipt.priorDocument, receipt.document].some(document =>
      document.activeProfileId === profileId || document.profiles.some(row => row.profileId === profileId)));
}
export function completedControlUpgradeArchiveIdentity(control: string, installationId: string, excludedProfileId?: string): string {
  const directory = join(control, "profile-control-upgrades"), ancestry = new Map<string, DirectoryIdentity>();
  const present = checked("profile-control-upgrades", () => noSymlinkAncestry(directory, ancestry));
  if (!present) return digest({ installationId, archive: null });
  checked("profile-control-upgrades", () => privateDirectory(directory));
  const root = checked("profile-control-upgrades", () => observe(directory));
  if (root === undefined) refused("profile-control-upgrades", "missing");
  const observed: Observations = new Map();
  const names = checked("profile-control-upgrades", () => readdirSync(directory).sort());
  const operations = checkNames(names);
  for (const name of names) observed.set(name, checked(name, () => observe(join(directory, name))));
  const groups = operations.map(operationId => readGroup(directory, operationId, installationId, observed));
  const inventory: Inventory = new Map(groups.flatMap(group => group.entries.map(entry => [entry.name, entry] as const)));
  for (const name of names) if (!inventory.has(name)) refused(name, "unexpected");
  for (const group of groups) checkRetained(inventory, group);
  checked("profile-control-upgrades", () => noSymlinkAncestry(directory, ancestry));
  if (checked("profile-control-upgrades", () => observe(directory)) !== root) refused("profile-control-upgrades", "changed");
  for (const [name, before] of observed) if (checked(name, () => observe(join(directory, name))) !== before) refused(name, "changed");
  if (excludedProfileId !== undefined && groups.some(group => retainsProfile(group, excludedProfileId))) fail("account-deletion-retained-installation-backup");
  return digest({ installationId, archive: root, entries: names.map(name => inventory.get(name)),
    observations: [...observed.keys()].sort().map(name => [name, observed.get(name)]) });
}
