import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { ProfileDatabaseBindingSchema, ProfileRegistryDocumentSchema } from "../../../../models/profiles/profile.js";
import { credentialHeadStateOf } from "../../../../rules/storage/credential-head.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { CanonicalCredentialHeadSchema, CanonicalCredentialRestoreSnapshotSchema } from "../../configuration/canonical-credential-store.js";
import { credentialKeyCustody } from "../../configuration/credential-key-custody.js";
import { digestPrivateAuthorityFile, readPrivateFile, sameDirectory } from "../../configuration/credential-safe-file.js";
import { fileStatus, privateFileNumber } from "../../file-identity.js";
import { assertRestoreRootMembership, restoreRetainedFilesDigest } from "../../maintenance/automatic-restore-files.js";
import { LostStoreSchema } from "../stopped-store-witness.js";
import { assertNoSymlinkComponents, lstatMaybe } from "../process-root.js";
import { DigestSchema, fail, readProfileEvidence } from "./control-files.js";
import { rawLocator, RuntimeLocatorSchema, type InstallationLocator } from "./locator-records.js";
import { StoppedRegistryV5Schema, ProfileContinuitySchema, type CompletedRestoreCustody } from "./profile-control-formats.js";
import { SqliteCompanionSuffixSchema } from "../../../../models/storage/storage-status.js";

const RestoreFileBindingSchema = z.strictObject({ byteSize: z.number().int().nonnegative(), sha256: z.string().regex(/^[0-9a-f]{64}$/u) });

const GenerationSchema = z.number().int().nonnegative();
export const ProfileRestoreContextSchema = z.lazy(() => z.strictObject({ binding: ProfileDatabaseBindingSchema, continuity: ProfileContinuitySchema,
  credentials: CanonicalCredentialRestoreSnapshotSchema, loss: LostStoreSchema.optional() }));
export type ProfileRestoreContext = z.infer<typeof ProfileRestoreContextSchema>;
export const AuthorityRestoreInputSchema = z.strictObject({ operationId: z.uuid(), profile: ProfileRestoreContextSchema,
  authorityPath: z.string().min(1), stagedPath: z.string().min(1), suspectPath: z.string().min(1),
  manifestPath: z.string().min(1), manifestSha256: DigestSchema,
  backupPath: z.string().min(1), backupSha256: DigestSchema,
  sourceDatabaseIdentity: DigestSchema, authorityGeneration: GenerationSchema,
  authorityContentFingerprint: DigestSchema,
  browserMembershipDigest: DigestSchema, retainedFilesDigest: DigestSchema, unresolvedWriteDigest: DigestSchema, backupTime: z.iso.datetime(), restoredAt: z.iso.datetime(),
  live: RestoreFileBindingSchema.nullable(), staged: RestoreFileBindingSchema, suspect: RestoreFileBindingSchema.nullable(),
  companions: z.array(z.strictObject({ suffix: SqliteCompanionSuffixSchema, binding: RestoreFileBindingSchema, suspect: RestoreFileBindingSchema })).max(2) });
export const AuthorityRestoreJournalSchema = z.strictObject({ schemaVersion: z.literal(3), phase: z.literal("restoring"),
  installationId: z.uuid(), source: RuntimeLocatorSchema, restoreAdmissionId: z.uuid(),
  restore: AuthorityRestoreInputSchema,
  invalidation: z.strictObject({ priorDocument: ProfileRegistryDocumentSchema, document: ProfileRegistryDocumentSchema, continuity: ProfileContinuitySchema }).optional() });
const PriorJournal = AuthorityRestoreJournalSchema.extend({
  invalidation: z.strictObject({ priorDocument: StoppedRegistryV5Schema, document: StoppedRegistryV5Schema, continuity: ProfileContinuitySchema }).optional(),
});
export type AuthorityRestoreJournal = z.infer<typeof AuthorityRestoreJournalSchema> | z.infer<typeof PriorJournal>;

export function restoreJournalFormat(locator: InstallationLocator) {
  assertNoSymlinkComponents(join(locator.stateRoot, "machine"));
  const marker = readProfileEvidence(join(locator.stateRoot, "machine", "profile-registry-version.json"),
    z.strictObject({ schemaVersion: z.union([z.literal(10), z.literal(11)]) }));
  return marker.schemaVersion === 10 ? PriorJournal : AuthorityRestoreJournalSchema;
}
export type AuthorityRestoreStage = "staged" | "renamed" | "settling";
export const AUTHORITY_RESTORE_EVENTS = ["begin", "rename", "record-invalidation", "unlink", "resume"] as const;
export type AuthorityRestoreEvent = (typeof AUTHORITY_RESTORE_EVENTS)[number];
export type AuthorityRestoreTransition =
  | Readonly<{ state: AuthorityRestoreStage | "absent" }>
  | Readonly<{ refused: "restore-pending" | "not-restoring" }>;

export function authorityRestoreStageOf(journal: Pick<AuthorityRestoreJournal, "invalidation">, stagedFilePresent: boolean): AuthorityRestoreStage {
  if (journal.invalidation === undefined) return stagedFilePresent ? "staged" : "renamed";
  if (stagedFilePresent) throw new Error("restore-recovery-file-changed");
  return "settling";
}

const AUTHORITY_RESTORE_NEXT: Readonly<Record<AuthorityRestoreStage | "absent", Partial<Record<AuthorityRestoreEvent, AuthorityRestoreStage | "absent">>>> = {
  absent: { begin: "staged" },
  staged: { rename: "renamed", resume: "staged" },
  renamed: { "record-invalidation": "settling", resume: "renamed" },
  settling: { unlink: "absent", resume: "settling" },
};

export function authorityRestoreTransition(stage: AuthorityRestoreStage | "absent", event: AuthorityRestoreEvent): AuthorityRestoreTransition {
  const next = AUTHORITY_RESTORE_NEXT[stage][event];
  if (next !== undefined) return { state: next };
  return { refused: event === "begin" ? "restore-pending" : "not-restoring" };
}

export function readAuthorityRestoreJournal(workspace: string, recovery?: "stopped"): AuthorityRestoreJournal | undefined {
  const file = readPrivateFile(join(workspace, ".tracker", "control", "journal.json"), { label: "lock", maxBytes: 16 * 1024 * 1024 });
  if (file === undefined) return undefined;
  try {
    const schema = recovery === "stopped" ? restoreJournalFormat(rawLocator(join(workspace, ".tracker", "control"), workspace)) : AuthorityRestoreJournalSchema;
    return schema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
  }
  catch (cause) {
    if (cause instanceof SyntaxError || cause instanceof z.ZodError) fail("profile-restore-journal-invalid");
    throw cause;
  }
}
export type AuthorityRestoreInput = z.infer<typeof AuthorityRestoreInputSchema>;
export type AuthorityRestoreVerifier = () => Readonly<{ authorityGeneration: number; authorityContentFingerprint: string }>;
export const JournalSchema = z.discriminatedUnion("phase", [
  AuthorityRestoreJournalSchema,
  z.strictObject({ schemaVersion: z.literal(1), phase: z.literal("adopting"), installationId: z.uuid() }),

]);

export function restoreFileBinding(path: string): z.infer<typeof RestoreFileBindingSchema> {
  const file = digestPrivateAuthorityFile(path);
  if (file === undefined) fail("restore data file is missing");
  return RestoreFileBindingSchema.parse({ byteSize: privateFileNumber(file.stat.size), sha256: file.digest });
}
export function sameRestoreFile(path: string, expected: z.infer<typeof RestoreFileBindingSchema>): void {
  if (canonicalJsonStringify(restoreFileBinding(path)) !== canonicalJsonStringify(expected)) fail("restore file binding mismatch");
}
function assertAbsentSuspect(input: AuthorityRestoreInput) {
  if (input.profile.loss?.file !== null || input.live !== null || input.suspect !== null || input.companions.length !== 0
      || ["", "-wal", "-shm", "-journal"].some(suffix => lstatMaybe(input.suspectPath + suffix))) fail("restore-missing-suspect-changed");
}

export function assertRestoreSuspect(input: AuthorityRestoreInput): void {
  assertRestoreRootMembership(dirname(input.authorityPath), input.operationId);
  if (restoreRetainedFilesDigest(dirname(input.authorityPath)) !== input.retainedFilesDigest) fail("restore-retained-files-changed");
  if (input.suspect === null || input.live === null) {
    assertAbsentSuspect(input);
    return;
  }
  sameRestoreFile(input.suspectPath, input.suspect);
  if(input.suspect.byteSize!==input.live.byteSize || input.suspect.sha256!==input.live.sha256)fail("restore suspect source binding mismatch");
  for(const suffix of ["-wal","-shm"] as const){
    const row=input.companions.find(value=>value.suffix===suffix),path=`${input.suspectPath}${suffix}`;
    if(row===undefined){if(existsSync(path))fail("restore suspect companion inventory mismatch");continue;}
    sameRestoreFile(path,row.suspect);
    if(row.suspect.byteSize!==row.binding.byteSize || row.suspect.sha256!==row.binding.sha256)fail("restore suspect companion source binding mismatch");
  }
}

export function assertCompletedRestoreCustody(locator: InstallationLocator, record: CompletedRestoreCustody): void {
  const root = join(locator.stateRoot, "profiles", record.profile.profileId), path = join(root, record.suspect.relativePath);
  if (record.profile.installationId !== locator.installationId || record.sourceGeneration > locator.generation
    || record.suspect.relativePath !== join("backups", "suspects", basename(path))
    || !basename(path).endsWith(`-${record.operationId}.sqlite`)) fail("completed-restore-profile-binding-mismatch");
  assertNoSymlinkComponents(path);
  const suspect = fileStatus(path);
  if (!sameDirectory({ device: suspect.dev, inode: suspect.ino }, { device: record.suspect.file.dev, inode: record.suspect.file.ino })
    || canonicalJsonStringify(restoreFileBinding(path)) !== canonicalJsonStringify({ byteSize: record.suspect.file.byteSize, sha256: record.suspect.file.sha256 })) fail("completed-restore-source-changed");
  for (const suffix of ["-wal", "-shm"] as const) {
    const companion = record.companions.find(row => row.suffix === suffix);
    if (companion === undefined) {
      if (lstatMaybe(`${path}${suffix}`)) fail("completed-restore-companion-inventory-mismatch");
    } else {
      const current = fileStatus(`${path}${suffix}`);
      if (!sameDirectory({ device: current.dev, inode: current.ino }, { device: companion.file.dev, inode: companion.file.ino })
        || canonicalJsonStringify(restoreFileBinding(`${path}${suffix}`)) !== canonicalJsonStringify({ byteSize: companion.file.byteSize, sha256: companion.file.sha256 })) fail("completed-restore-source-changed");
    }
  }
  if (lstatMaybe(`${path}-journal`)) fail("completed-restore-companion-inventory-mismatch");
}

export function assertRestoreCredentialSnapshot(locator: InstallationLocator, profile: ProfileRestoreContext): void {
  const { credentials, binding } = profile;
  if (binding.installationId !== locator.installationId || canonicalJsonStringify(credentials.binding) !== canonicalJsonStringify(binding)) fail("profile-restore-credential-binding-mismatch");
  const path = join(locator.stateRoot, "machine", "credential-keys", `${binding.profileId}.json`), file = readPrivateFile(path, { label: "lock", maxBytes: 25 * 1024 * 1024 });
  if (file === undefined || createHash("sha256").update(file.bytes).digest("hex") !== credentials.digest) fail("profile-restore-credential-head-changed");
  const head = CanonicalCredentialHeadSchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
  if (credentialHeadStateOf(head, "unread") !== "active" || head.installationId !== binding.installationId || head.profileId !== binding.profileId
    || head.key.installationId !== binding.installationId || head.key.profileId !== binding.profileId
    || head.key.keyId !== credentials.keyId || head.generation !== credentials.generation
    || canonicalJsonStringify(head.counters) !== canonicalJsonStringify(credentials.counters)
    || canonicalJsonStringify(head.retired) !== canonicalJsonStringify(credentials.retired)) fail("profile-restore-credential-head-changed");
  credentialKeyCustody.read(head.key);
}

function assertSourceEvidence(input: AuthorityRestoreInput) {
  const loss = input.profile.loss;
  if (loss ? canonicalJsonStringify(loss.file) !== canonicalJsonStringify(input.live)
    || loss.witness.installationId !== input.profile.binding.installationId || loss.witness.profileId !== input.profile.binding.profileId
    || loss.witness.generation < input.authorityGeneration || loss.witness.fences !== input.unresolvedWriteDigest || loss.witness.sourceDatabaseIdentity !== input.sourceDatabaseIdentity
    : input.live === null || input.suspect === null) fail("restore-source-evidence-mismatch");
}

export function checkRestoreInput(locator: InstallationLocator, input: AuthorityRestoreInput): void {
  for (const path of [input.authorityPath, input.stagedPath, input.suspectPath, input.manifestPath, input.backupPath]) {
    if (!isAbsolute(path) || resolve(path) !== path) fail("restore path must be absolute and canonical");
    assertNoSymlinkComponents(path);
  }
  const root = join(locator.stateRoot, "profiles", input.profile.binding.profileId);
  if (input.profile.binding.installationId !== locator.installationId || input.profile.continuity.installationId !== locator.installationId) fail("restore profile installation mismatch");
  assertRestoreCredentialSnapshot(locator, input.profile);
  assertSourceEvidence(input);
  if (input.authorityPath !== join(root, "state.db")
    || input.stagedPath !== join(root, `.restore-${input.operationId}.sqlite.tmp`)
    || dirname(input.suspectPath) !== join(root, "backups", "suspects")
    || dirname(input.backupPath) !== join(root, "backups", "authority") || dirname(input.manifestPath) !== join(root, "backups", "authority")
    || !basename(input.suspectPath).endsWith(`-${input.operationId}.sqlite`)
    || new Set(input.companions.map(row => row.suffix)).size !== input.companions.length) fail("restore path or companion binding mismatch");
}
