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
  AuthorityRestoreInputSchema, AuthorityRestoreJournalSchema, ProfileRestoreContextSchema,
  assertRestoreCredentialSnapshot, assertRestoreSuspect, authorityRestoreStageOf, authorityRestoreTransition,
  restoreJournalFormat, checkRestoreInput, restoreFileBinding, sameRestoreFile,
  type AuthorityRestoreInput, type AuthorityRestoreJournal, type AuthorityRestoreVerifier, type ProfileRestoreContext,
} from "./authority-restore-evidence.js";
import { atomicJson, DigestSchema, fail, readStrict } from "./control-files.js";
import type { AuthorityRestoreMethods, InstallationMutation } from "./installation-types.js";
import { rawLocator, type InstallationLocator } from "./locator-records.js";
import { ProfileContinuitySchema, StoppedRegistryV5Schema, StoppedOperationV5Schema } from "./profile-control-formats.js";
import { profileRegistryWitness } from "./profile-registry-evidence.js";

type RestoreLease = Readonly<{
  control: string;
  workspace: string;
  resolvedLocator: InstallationLocator;
  assertHeld(): void;
  assertBeforeJournal?(): void;
  assertRestoreHeld(restore: OfflineMaintenanceOperation): void;
  recoveryId: string | undefined;
  format: ReturnType<typeof restoreJournalFormat>;
  recovers(restore: OfflineMaintenanceOperation): boolean;
  readRegistry(): ProfileRegistryDocument;
  publishInvalidatedRegistry(before: ProfileRegistryDocument, next: ProfileRegistryDocument): void;
  mutate: InstallationMutation;
}>;

type ProfileContinuity = z.infer<typeof ProfileContinuitySchema>;
type RestoreRegistryFiles = Readonly<{ continuityPath: string; registryPath: string; continuity: ProfileContinuity }>;
type RestoreInvalidation = NonNullable<AuthorityRestoreJournal["invalidation"]>;
type RestoreRegistryDocument = ProfileRegistryDocument | z.infer<typeof StoppedRegistryV5Schema>;

export function isPredecessorRestoreFormat(locator: InstallationLocator): boolean {
  return restoreJournalFormat(locator) !== AuthorityRestoreJournalSchema;
}

export function createAuthorityRestore(ports: Omit<RestoreLease, "format">): AuthorityRestoreMethods {
  const lease = { ...ports, format: ports.recoveryId === undefined && ports.assertBeforeJournal === undefined
    ? AuthorityRestoreJournalSchema : restoreJournalFormat(ports.resolvedLocator) };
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
  lease.assertBeforeJournal?.();
  const binding = { installationId: locator.installationId, profileId }, root = join(locator.stateRoot, "profiles", profileId);
  restoreRegistry(lease);
  if (lstatMaybe(join(control, "profile-publication.json")) || lstatMaybe(join(control, "journal.json"))) fail("profile-restore-operation-busy");
  const continuity = readStrict(join(control, "profile-registry.json"), ProfileContinuitySchema);
  if (priorRestore(lease) && (!loss || !lease.assertBeforeJournal)) fail("profile-restore-loss-required");
  if (loss) assertLoss(restoreStore(lease, binding), loss);
  else {
    assertProfileRestoreDatabaseBinding(join(root, "state.db"), binding);
    assertReadableStore({ control, stateRoot: locator.stateRoot, binding });
  }
  const context = ProfileRestoreContextSchema.parse({ binding, continuity, credentials, ...(loss ? { loss } : {}) });
  assertRestoreCredentialSnapshot(locator, context);
  return context;
}

function pendingRestore(lease: RestoreLease) {
  const path = join(lease.control, "journal.json");
  if (!priorRestore(lease) && lease.recoveryId === undefined) return readStrict(path, AuthorityRestoreJournalSchema);
  if (lease.format !== restoreJournalFormat(lease.resolvedLocator)) fail("profile-restore-control-changed");
  const pending = lease.format.parse(readStrict(path, z.unknown()));
  if (lease.recoveryId !== undefined && pending.restore.operationId !== lease.recoveryId) fail("profile-restore-custody-mismatch");
  return pending;
}

function priorRestore(lease: RestoreLease) {
  return lease.format !== AuthorityRestoreJournalSchema;
}

function restoreStore(lease: RestoreLease, binding: ProfileRestoreContext["binding"]) {
  return { control: lease.control, stateRoot: lease.resolvedLocator.stateRoot, binding,
    ...(lease.assertBeforeJournal && { assertRestoreHeld: lease.assertBeforeJournal }) };
}

function restoreRegistry(lease: RestoreLease) {
  if (!priorRestore(lease)) return lease.readRegistry();
  const { installationId, stateRoot } = lease.resolvedLocator;
  const path = join(stateRoot, "machine", "profiles.json");
  const document = readStrict(path, StoppedRegistryV5Schema);
  const expected = profileRegistryWitness(installationId, path, document, StoppedOperationV5Schema);
  if (canonicalJsonStringify(expected) !== canonicalJsonStringify(readStrict(join(lease.control, "profile-registry.json"), ProfileContinuitySchema))) {
    fail("profile-restore-control-changed");
  }
  return document;
}

function invalidated(document: ReturnType<typeof restoreRegistry>) {
  const sessionGeneration = document.sessionGeneration + 1;
  return document.schemaVersion === 5 ? StoppedRegistryV5Schema.parse({ ...document, revision: document.revision + 1, sessionGeneration })
    : advanceProfileRegistryDocument(document, { sessionGeneration });
}

function assertProfileRestoreHeld(lease: RestoreLease, input: AuthorityRestoreInput, restore: OfflineMaintenanceOperation): void {
  const { control, resolvedLocator: locator } = lease;
  lease.assertHeld(); lease.assertRestoreHeld(restore);
  const pending = pendingRestore(lease);
  if (pending.installationId !== locator.installationId || (pending.restoreAdmissionId !== restore.operationId && !lease.recovers(restore))
    || canonicalJsonStringify(pending.restore) !== canonicalJsonStringify(input)
    || canonicalJsonStringify(pending.source) !== canonicalJsonStringify(locator)) fail("profile-restore-custody-mismatch");
  checkRestoreInput(locator, input);
  assertRestoreCredentialSnapshot(locator, input.profile);
  if (lstatMaybe(join(control, "profile-publication.json"))) fail("profile-restore-erasure-pending");
  if (priorRestore(lease) && ["account-deletion.json", "login-removal.json", "profile-control-upgrade.json"].some(name => lstatMaybe(join(control, name)))) {
    fail("profile-login-upgrade-conflicting-journals");
  }
  if (pending.invalidation === undefined) {
    restoreRegistry(lease);
    if (priorRestore(lease) && !input.profile.loss) assertReadableStore({ control, stateRoot: locator.stateRoot,
      binding: input.profile.binding, assertRestoreHeld: () => lease.assertRestoreHeld(restore) });
    const current = readStrict(join(control, "profile-registry.json"), ProfileContinuitySchema);
    if (canonicalJsonStringify(current) !== canonicalJsonStringify(input.profile.continuity)) fail("profile-restore-control-changed");
  }
}

function readAuthorityRestore(lease: RestoreLease, operationId: string): AuthorityRestoreInput {
  const { resolvedLocator: locator } = lease;
  lease.assertHeld();
  const pending = pendingRestore(lease);
  if (pending.installationId !== locator.installationId || pending.restore.operationId !== operationId
    || canonicalJsonStringify(pending.source) !== canonicalJsonStringify(locator)) fail("restore recovery operation binding mismatch");
  return AuthorityRestoreInputSchema.parse(pending.restore);
}

function beginAuthorityRestore(lease: RestoreLease, input: AuthorityRestoreInput, restore: OfflineMaintenanceOperation): void {
  const { control, workspace, resolvedLocator: locator } = lease;
  const parsed = AuthorityRestoreInputSchema.parse(input);
  lease.assertHeld(); lease.assertRestoreHeld(restore); checkRestoreInput(locator, parsed);
  lease.assertBeforeJournal?.();
  if (priorRestore(lease) && (!parsed.profile.loss || !lease.assertBeforeJournal)) fail("profile-restore-loss-required");
  if (parsed.profile.loss) assertLoss(restoreStore(lease, parsed.profile.binding), parsed.profile.loss);
  else {
    assertProfileRestoreDatabaseBinding(parsed.authorityPath, parsed.profile.binding);
    assertReadableStore({ control, stateRoot: locator.stateRoot, binding: parsed.profile.binding });
  }
  assertProfileRestoreDatabaseBinding(parsed.stagedPath, parsed.profile.binding);
  lease.mutate(() => {
    lease.assertHeld(); lease.assertRestoreHeld(restore);
    lease.assertBeforeJournal?.();
    restoreRegistry(lease);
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
    atomicJson(join(control, "journal.json"), lease.format.parse({ schemaVersion: 3,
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
  const document = restoreRegistry(lease);
  if (canonicalJsonStringify(continuity) !== canonicalJsonStringify(input.profile.continuity)) fail("profile-restore-control-changed");
  const next = invalidated(document);
  const journal = lease.format.parse({ ...pending, invalidation: { priorDocument: document, document: next, continuity } });
  atomicJson(join(lease.control, "journal.json"), journal);
  return journal;
}

function invalidationOperationSchema(lease: RestoreLease) {
  return priorRestore(lease) ? StoppedOperationV5Schema : undefined;
}

function assertInvalidationRecord(lease: RestoreLease, invalidation: RestoreInvalidation, input: AuthorityRestoreInput, registryPath: string): void {
  const { installationId } = lease.resolvedLocator;
  const schema = invalidationOperationSchema(lease);
  if (invalidation.priorDocument.installationId !== installationId || invalidation.document.installationId !== installationId
    || canonicalJsonStringify(invalidation.continuity) !== canonicalJsonStringify(input.profile.continuity)
    || canonicalJsonStringify(profileRegistryWitness(installationId, registryPath, invalidation.priorDocument, schema)) !== canonicalJsonStringify(invalidation.continuity)
    || canonicalJsonStringify(invalidation.document) !== canonicalJsonStringify(invalidated(invalidation.priorDocument))) fail("profile-restore-invalidation-uncertain");
}

function writeInvalidatedRegistry(lease: RestoreLease, registryPath: string, currentDocument: RestoreRegistryDocument, document: RestoreRegistryDocument): void {
  if (currentDocument.schemaVersion === 5 && document.schemaVersion === 5) atomicJson(registryPath, document);
  else if (currentDocument.schemaVersion === 6 && document.schemaVersion === 6) lease.publishInvalidatedRegistry(currentDocument, document);
  else fail("profile-restore-invalidation-uncertain");
}

function publishInvalidation(lease: RestoreLease, pending: AuthorityRestoreJournal, input: AuthorityRestoreInput,
  { continuityPath, registryPath, continuity }: RestoreRegistryFiles): void {
  const { installationId } = lease.resolvedLocator;
  const invalidation = pending.invalidation;
  if (invalidation === undefined) fail("profile-restore-invalidation-missing");
  assertInvalidationRecord(lease, invalidation, input, registryPath);
  const schema = invalidationOperationSchema(lease);
  const currentDocument = schema ? readStrict(registryPath, StoppedRegistryV5Schema) : readStrict(registryPath, ProfileRegistryDocumentSchema);
  if (canonicalJsonStringify(currentDocument) !== canonicalJsonStringify(invalidation.document)
    && canonicalJsonStringify(currentDocument) !== canonicalJsonStringify(invalidation.priorDocument)) fail("profile-restore-invalidation-uncertain");
  const nextContinuity = profileRegistryWitness(installationId, registryPath, invalidation.document, schema);
  if (canonicalJsonStringify(continuity) !== canonicalJsonStringify(invalidation.continuity)
    && canonicalJsonStringify(continuity) !== canonicalJsonStringify(nextContinuity)) fail("profile-restore-invalidation-control-changed");
  if (canonicalJsonStringify(currentDocument) !== canonicalJsonStringify(invalidation.document)) {
    if (canonicalJsonStringify(continuity) !== canonicalJsonStringify(invalidation.continuity)) fail("profile-restore-invalidation-control-changed");
    writeInvalidatedRegistry(lease, registryPath, currentDocument, invalidation.document);
  }
  atomicJson(continuityPath, nextContinuity);
}

function settleAuthorityRestore(lease: RestoreLease, input: AuthorityRestoreInput, verify: AuthorityRestoreVerifier,
  restore: OfflineMaintenanceOperation): void {
  const { control, resolvedLocator: locator } = lease;
  const parsed = AuthorityRestoreInputSchema.parse(input);
  lease.assertHeld(); lease.assertRestoreHeld(restore);
  assertProfileRestoreDatabaseBinding(parsed.authorityPath, parsed.profile.binding);
  const verified = z.strictObject({ authorityGeneration: AuthorityRestoreInputSchema.shape.authorityGeneration, authorityContentFingerprint: DigestSchema }).parse(verify());
  lease.mutate(() => {
    lease.assertHeld(); lease.assertRestoreHeld(restore);
    const pending = pendingRestore(lease);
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
    const store = { control, stateRoot: locator.stateRoot, binding: parsed.profile.binding,
      ...(priorRestore(lease) ? { assertRestoreHeld: () => assertProfileRestoreHeld(lease, parsed, restore) } : {}) };
    if (parsed.profile.loss) assertReplayWitness(store, parsed.profile.loss.witness, parsed.operationId, pending.invalidation !== undefined);
    inspectStoppedStore(store, "restore", parsed.operationId);
    unlinkSync(join(control, "journal.json")); fsyncPath(control);
  });
}
