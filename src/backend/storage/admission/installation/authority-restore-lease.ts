import { existsSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { advanceProfileRegistryDocument, ProfileRegistryDocumentSchema, type ProfileRegistryDocument } from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { fsyncPath } from "../../private-path.js";
import { assertProfileRestoreDatabaseBinding } from "../../sqlite/profile-local-databases.js";
import type { OfflineMaintenanceOperation } from "../lifetime-lock.js";
import { assertLoss } from "../lost-store.js";
import { assertReadableStore, assertReplayWitness, inspectStoppedStore } from "../stopped-store-witness.js";
import { lstatMaybe } from "../process-root.js";
import {
  AuthorityRestoreInputSchema, AuthorityRestoreJournalSchema, GenerationSchema, ProfileRestoreContextSchema,
  assertRestoreCredentialSnapshot, assertRestoreSuspect, authorityRestoreStageOf, authorityRestoreTransition,
  checkRestoreInput, restoreFileBinding, sameRestoreFile,
  type AuthorityRestoreInput, type AuthorityRestoreJournal, type AuthorityRestoreVerifier, type ProfileRestoreContext,
} from "./authority-restore-evidence.js";
import { atomicJson, DigestSchema, fail, readStrict } from "./control-files.js";
import type { AuthorityRestoreMethods, InstallationMutation } from "./installation-types.js";
import { rawLocator, type InstallationLocator } from "./locator-records.js";
import { ProfileContinuitySchema } from "./profile-control-formats.js";
import { profileRegistryWitness } from "./profile-registry-evidence.js";

type RestoreLease = Readonly<{
  control: string;
  workspace: string;
  resolvedLocator: InstallationLocator;
  assertHeld(): void;
  assertRestoreHeld(restore: OfflineMaintenanceOperation): void;
  recovers(restore: OfflineMaintenanceOperation): boolean;
  readRegistry(): ProfileRegistryDocument;
  publishInvalidatedRegistry(before: ProfileRegistryDocument, next: ProfileRegistryDocument): void;
  mutate: InstallationMutation;
}>;

type ProfileContinuity = z.infer<typeof ProfileContinuitySchema>;
type RestoreRegistryFiles = Readonly<{ continuityPath: string; registryPath: string; continuity: ProfileContinuity }>;

export function createAuthorityRestore(lease: RestoreLease): AuthorityRestoreMethods {
  return {
    captureProfileRestore: (profileId, credentials, loss) => captureProfileRestore(lease, profileId, credentials, loss),
    assertProfileRestoreHeld: (input, restore) => assertProfileRestoreHeld(lease, input, restore),
    readAuthorityRestore: operationId => readAuthorityRestore(lease, operationId),
    beginAuthorityRestore: (input, restore) => beginAuthorityRestore(lease, input, restore),
    settleAuthorityRestore: (input, verify, restore) => settleAuthorityRestore(lease, input, verify, restore),
  };
}

function captureProfileRestore(lease: RestoreLease, profileId: string,
  credentials: ProfileRestoreContext["credentials"], loss?: ProfileRestoreContext["loss"]): ProfileRestoreContext {
  const { control, resolvedLocator: locator } = lease;
  lease.assertHeld();
  const binding = { installationId: locator.installationId, profileId }, root = join(locator.stateRoot, "profiles", profileId);
  lease.readRegistry();
  if (lstatMaybe(join(control, "profile-publication.json")) || lstatMaybe(join(control, "journal.json"))) fail("profile-restore-operation-busy");
  const continuity = readStrict(join(control, "profile-registry.json"), ProfileContinuitySchema);
  if (loss) assertLoss({ control, stateRoot: locator.stateRoot, binding }, loss);
  else {
    assertProfileRestoreDatabaseBinding(join(root, "state.db"), binding);
    assertReadableStore({ control, stateRoot: locator.stateRoot, binding });
  }
  const context = ProfileRestoreContextSchema.parse({ binding, continuity, credentials, ...(loss ? { loss } : {}) });
  assertRestoreCredentialSnapshot(locator, context);
  return context;
}

function assertProfileRestoreHeld(lease: RestoreLease, input: AuthorityRestoreInput, restore: OfflineMaintenanceOperation): void {
  const { control, resolvedLocator: locator } = lease;
  lease.assertHeld(); lease.assertRestoreHeld(restore);
  const pending = readStrict(join(control, "journal.json"), AuthorityRestoreJournalSchema);
  if (pending.installationId !== locator.installationId || (pending.restoreAdmissionId !== restore.operationId && !lease.recovers(restore))
    || canonicalJsonStringify(pending.restore) !== canonicalJsonStringify(input)
    || canonicalJsonStringify(pending.source) !== canonicalJsonStringify(locator)) fail("profile-restore-custody-mismatch");
  checkRestoreInput(locator, input);
  assertRestoreCredentialSnapshot(locator, input.profile);
  if (lstatMaybe(join(control, "profile-publication.json"))) fail("profile-restore-erasure-pending");
  if (pending.invalidation === undefined) {
    lease.readRegistry();
    const current = readStrict(join(control, "profile-registry.json"), ProfileContinuitySchema);
    if (canonicalJsonStringify(current) !== canonicalJsonStringify(input.profile.continuity)) fail("profile-restore-control-changed");
  }
}

function readAuthorityRestore(lease: RestoreLease, operationId: string): AuthorityRestoreInput {
  const { control, resolvedLocator: locator } = lease;
  lease.assertHeld();
  const pending = readStrict(join(control, "journal.json"), AuthorityRestoreJournalSchema);
  if (pending.installationId !== locator.installationId || pending.restore.operationId !== operationId
    || canonicalJsonStringify(pending.source) !== canonicalJsonStringify(locator)) fail("restore recovery operation binding mismatch");
  return AuthorityRestoreInputSchema.parse(pending.restore);
}

function beginAuthorityRestore(lease: RestoreLease, input: AuthorityRestoreInput, restore: OfflineMaintenanceOperation): void {
  const { control, workspace, resolvedLocator: locator } = lease;
  const parsed = AuthorityRestoreInputSchema.parse(input);
  lease.assertHeld(); lease.assertRestoreHeld(restore); checkRestoreInput(locator, parsed);
  if (parsed.profile.loss) assertLoss({ control, stateRoot: locator.stateRoot, binding: parsed.profile.binding }, parsed.profile.loss);
  else {
    assertProfileRestoreDatabaseBinding(parsed.authorityPath, parsed.profile.binding);
    assertReadableStore({ control, stateRoot: locator.stateRoot, binding: parsed.profile.binding });
  }
  assertProfileRestoreDatabaseBinding(parsed.stagedPath, parsed.profile.binding);
  lease.mutate(() => {
    lease.assertHeld(); lease.assertRestoreHeld(restore);
    lease.readRegistry();
    if (lstatMaybe(join(control, "profile-publication.json"))) fail("profile-restore-erasure-pending");
    const continuity = readStrict(join(control, "profile-registry.json"), ProfileContinuitySchema);
    if (canonicalJsonStringify(continuity) !== canonicalJsonStringify(parsed.profile.continuity)) fail("profile-restore-control-changed");
    assertRestoreCredentialSnapshot(locator, parsed.profile);
    if (existsSync(join(control, "journal.json"))) fail("installation operation already pending");
    if (canonicalJsonStringify(rawLocator(control, workspace)) !== canonicalJsonStringify(locator)) fail("restore source locator changed");
    if (parsed.live) sameRestoreFile(parsed.authorityPath, parsed.live);
    else if (lstatMaybe(parsed.authorityPath)) fail("restore-source-reappeared");
    sameRestoreFile(parsed.stagedPath, parsed.staged);
    assertRestoreSuspect(parsed);
    if (restoreFileBinding(parsed.manifestPath).sha256 !== parsed.manifestSha256
      || restoreFileBinding(parsed.backupPath).sha256 !== parsed.backupSha256) fail("restore backup binding mismatch");
    for (const row of parsed.companions) sameRestoreFile(`${parsed.authorityPath}${row.suffix}`, row.binding);
    for (const suffix of ["-wal", "-shm"] as const) {
      if (existsSync(`${parsed.authorityPath}${suffix}`) !== parsed.companions.some(row => row.suffix === suffix)) fail("restore companion inventory changed");
    }
    atomicJson(join(control, "journal.json"), AuthorityRestoreJournalSchema.parse({ schemaVersion: 3,
      phase: "restoring", installationId: locator.installationId, source: locator,
      restoreAdmissionId: restore.operationId, restore: parsed }));
  });
}

function verifySettledAuthority(locator: InstallationLocator, input: AuthorityRestoreInput, verified: ReturnType<AuthorityRestoreVerifier>): void {
  checkRestoreInput(locator, input);
  assertRestoreSuspect(input);
  if (restoreFileBinding(input.manifestPath).sha256 !== input.manifestSha256
    || restoreFileBinding(input.backupPath).sha256 !== input.backupSha256) fail("restore settlement backup binding mismatch");
  sameRestoreFile(input.authorityPath, input.staged);
  for (const suffix of ["-wal", "-shm"] as const) {
    if (existsSync(`${input.authorityPath}${suffix}`)) fail("restore settlement companion outcome unproved");
  }
  if (verified.authorityGeneration !== input.authorityGeneration
    || verified.authorityContentFingerprint !== input.authorityContentFingerprint) fail("restore settlement authority proof mismatch");
  sameRestoreFile(input.authorityPath, input.staged);
  assertRestoreSuspect(input);
  assertRestoreCredentialSnapshot(locator, input.profile);
}

function captureInvalidation(lease: RestoreLease, pending: AuthorityRestoreJournal, input: AuthorityRestoreInput,
  continuity: ProfileContinuity): AuthorityRestoreJournal {
  if (pending.invalidation !== undefined) return pending;
  if ("refused" in authorityRestoreTransition(authorityRestoreStageOf(pending, existsSync(input.stagedPath)), "record-invalidation")) fail("profile-restore-invalidation-uncertain");
  const document = lease.readRegistry();
  if (canonicalJsonStringify(continuity) !== canonicalJsonStringify(input.profile.continuity)) fail("profile-restore-control-changed");
  const next = advanceProfileRegistryDocument(document, { sessionGeneration: document.sessionGeneration + 1 });
  const journal = AuthorityRestoreJournalSchema.parse({ ...pending, invalidation: { priorDocument: document, document: next, continuity } });
  atomicJson(join(lease.control, "journal.json"), journal);
  return journal;
}

function publishInvalidation(lease: RestoreLease, pending: AuthorityRestoreJournal, input: AuthorityRestoreInput,
  { continuityPath, registryPath, continuity }: RestoreRegistryFiles): void {
  const { installationId } = lease.resolvedLocator;
  const invalidation = pending.invalidation;
  if (invalidation === undefined) fail("profile-restore-invalidation-missing");
  if (invalidation.priorDocument.installationId !== installationId || invalidation.document.installationId !== installationId
    || canonicalJsonStringify(invalidation.continuity) !== canonicalJsonStringify(input.profile.continuity)
    || canonicalJsonStringify(profileRegistryWitness(installationId, registryPath, invalidation.priorDocument)) !== canonicalJsonStringify(invalidation.continuity)
    || canonicalJsonStringify(invalidation.document) !== canonicalJsonStringify(advanceProfileRegistryDocument(invalidation.priorDocument,
      { sessionGeneration: invalidation.priorDocument.sessionGeneration + 1 }))) fail("profile-restore-invalidation-uncertain");
  const currentDocument = readStrict(registryPath, ProfileRegistryDocumentSchema);
  if (canonicalJsonStringify(currentDocument) !== canonicalJsonStringify(invalidation.document)
    && canonicalJsonStringify(currentDocument) !== canonicalJsonStringify(invalidation.priorDocument)) fail("profile-restore-invalidation-uncertain");
  const nextContinuity = profileRegistryWitness(installationId, registryPath, invalidation.document);
  if (canonicalJsonStringify(continuity) !== canonicalJsonStringify(invalidation.continuity)
    && canonicalJsonStringify(continuity) !== canonicalJsonStringify(nextContinuity)) fail("profile-restore-invalidation-control-changed");
  if (canonicalJsonStringify(currentDocument) !== canonicalJsonStringify(invalidation.document)) {
    lease.publishInvalidatedRegistry(currentDocument, invalidation.document);
  }
  atomicJson(continuityPath, nextContinuity);
}

function settleAuthorityRestore(lease: RestoreLease, input: AuthorityRestoreInput, verify: AuthorityRestoreVerifier,
  restore: OfflineMaintenanceOperation): void {
  const { control, resolvedLocator: locator } = lease;
  const parsed = AuthorityRestoreInputSchema.parse(input);
  lease.assertHeld(); lease.assertRestoreHeld(restore);
  assertProfileRestoreDatabaseBinding(parsed.authorityPath, parsed.profile.binding);
  const verified = z.strictObject({ authorityGeneration: GenerationSchema, authorityContentFingerprint: DigestSchema }).parse(verify());
  lease.mutate(() => {
    lease.assertHeld(); lease.assertRestoreHeld(restore);
    const pending = readStrict(join(control, "journal.json"), AuthorityRestoreJournalSchema);
    if (pending.installationId !== locator.installationId
      || canonicalJsonStringify(pending.source) !== canonicalJsonStringify(locator)
      || canonicalJsonStringify(pending.restore) !== canonicalJsonStringify(parsed)) fail("restore settlement operation binding mismatch");
    verifySettledAuthority(locator, parsed, verified);
    if (lstatMaybe(join(control, "profile-publication.json"))) fail("profile-restore-erasure-pending");
    const continuityPath = join(control, "profile-registry.json"), registryPath = join(locator.stateRoot, "machine", "profiles.json");
    const continuity = readStrict(continuityPath, ProfileContinuitySchema);
    const journal = captureInvalidation(lease, pending, parsed, continuity);
    publishInvalidation(lease, journal, parsed, { continuityPath, registryPath, continuity });
    sameRestoreFile(parsed.authorityPath, parsed.staged);
    assertRestoreSuspect(parsed);
    atomicJson(join(control, `automatic-repair-${parsed.profile.binding.profileId}.json`), {
      schemaVersion: 1, installationId: locator.installationId, profileId: parsed.profile.binding.profileId,
      operationId: parsed.operationId, backupTime: parsed.backupTime, restoredAt: parsed.restoredAt,
      authorityGeneration: parsed.authorityGeneration, manifestFileName: basename(parsed.manifestPath) });
    if ("refused" in authorityRestoreTransition(authorityRestoreStageOf(journal, existsSync(parsed.stagedPath)), "unlink")) fail("profile-restore-invalidation-missing");
    const store = { control, stateRoot: locator.stateRoot, binding: parsed.profile.binding };
    if (parsed.profile.loss) assertReplayWitness(store, parsed.profile.loss.witness, parsed.operationId, pending.invalidation !== undefined);
    inspectStoppedStore(store, "restore", parsed.operationId);
    unlinkSync(join(control, "journal.json")); fsyncPath(control);
  });
}
