import { createHash } from "node:crypto";
import { rmSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { advanceProfileRegistryDocument, ProfileRegistryDocumentSchema, SignUpOperationSchema, type ProfileRegistryDocument, type SignUpOperation } from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { canonicalCredentialHeadReading, CanonicalCredentialHeadSchema, type CanonicalCredentialPublicationSourceSchema } from "../../configuration/canonical-credential-store.js";
import { credentialKeyCustody } from "../../configuration/credential-key-custody.js";
import { fileIdentityObservation, readPrivateFile, sameDirectory, unpublishedDraftAbortMembership } from "../../configuration/credential-safe-file.js";
import { profileAuthorityFileWitnesses } from "../../maintenance/existing-data-backup-files.js";
import { fsyncPath } from "../../private-path.js";
import { assertCanonicalProfileBinding } from "../../sqlite/profile-local-databases.js";
import { requireRuntimeAdmission } from "../admission-identity.js";
import type { RuntimeAdmission } from "../admission.js";
import { lstatMaybe } from "../process-root.js";
import { atomicJson, fail, readProfileEvidence, readStrict } from "./control-files.js";
import { sameControlUpgradeFile } from "./control-upgrade-files.js";
import type { InstallationMode, InstallationMutation } from "./installation-types.js";
import type { InstallationLocator } from "./locator-records.js";
import { ProfileContinuitySchema, StoppedOperationV5Schema, StoppedRegistryV5Schema } from "./profile-control-formats.js";
import { ProfilePublicationSchema, StoppedPublicationSchema, profileRegistryWitness } from "./profile-registry-evidence.js";
import { prepareRegistryWrite } from "./registry-publication.js";

type IncompleteDraft = Extract<z.infer<typeof ProfilePublicationSchema>, { kind: "incomplete-profile-draft" }>;

function assertIncompleteDraftTarget(locator: InstallationLocator, intent: IncompleteDraft, binding: {
  installationId: string; profileId: string;
}): void {
  const { capture, priorDocument } = intent, operation = capture.operation;
  const target = priorDocument.profiles.find(row => row.profileId === operation.profileId);
  if (intent.installationId !== locator.installationId || binding.installationId !== locator.installationId || binding.profileId !== operation.profileId
    || target === undefined || (target.registration.onboardingCompletion !== undefined || target.registration.workspace) || target.duoState !== "not-set-up" || target.migratedFromLegacy !== undefined
    || target.registration.operationId !== operation.operationId || target.registration.commandId !== operation.commandId || target.registration.writeId !== operation.writeId) fail("profile-incomplete-reclassification-invalid");
}

function assertIncompleteDraftOperation(operation: IncompleteDraft["capture"]["operation"]): void {
  if (operation.phase !== "applying" || operation.credentials.phase !== "ready" || operation.onboarding === undefined || operation.onboarding.attempts.length !== 0
    || operation.onboarding.finish !== undefined || operation.onboarding.abort !== undefined) fail("profile-incomplete-reclassification-invalid");
}

function assertIncompleteDraftDelta(intent: IncompleteDraft): void {
  const { capture: { operation }, priorDocument, document } = intent;
  if (canonicalJsonStringify(document) !== canonicalJsonStringify(advanceProfileRegistryDocument(priorDocument, { profiles: priorDocument.profiles.filter(row => row.profileId !== operation.profileId),
      activeProfileId: priorDocument.activeProfileId === operation.profileId ? null : priorDocument.activeProfileId, sessionGeneration: priorDocument.sessionGeneration + 1 }))
    || priorDocument.profiles.filter(row => row.profileId === operation.profileId).length !== 1) fail("profile-incomplete-reclassification-invalid");
}

function assertIncompleteDraftSources(locator: InstallationLocator, intent: IncompleteDraft, root: string,
  binding: Readonly<{ installationId: string; profileId: string }>): void {
  const { capture } = intent, operation = capture.operation;
  if (canonicalJsonStringify(unpublishedDraftAbortMembership(root)) !== canonicalJsonStringify(capture.membership)) fail("profile-incomplete-copy-membership-changed");
  assertCanonicalProfileBinding(join(root, "state.db"), binding);
  if (canonicalJsonStringify(profileAuthorityFileWitnesses(root)) !== canonicalJsonStringify(capture.databases)) fail("profile-incomplete-source-changed");
  const sources = [{ path: join(locator.stateRoot, "machine", "credential-keys", `${operation.profileId}.json`), file: capture.credentials.head },
    ...capture.credentials.files.map(file => ({ path: file.kind === "duo" ? join(locator.stateRoot, "machine", "duo-credentials", `${operation.profileId}.json`)
      : join(root, "credentials", file.kind === "protected" ? "protected.json" : "chatgpt-account.json"), file: { device: file.device, inode: file.inode, digest: file.digest } }))];
  for (const source of sources) if (!sameControlUpgradeFile(source.path, source.file, 25 * 1024 * 1024)) fail("profile-incomplete-source-changed");
}

export function prepareIncompleteProfileDraft(control: string, locator: InstallationLocator,
  intent: IncompleteDraft): () => void {
  const { capture, prior, priorDocument, document } = intent, operation = capture.operation;
  const binding = { installationId: locator.installationId, profileId: operation.profileId };
  assertIncompleteDraftTarget(locator, intent, binding);
  assertIncompleteDraftOperation(operation);
  assertIncompleteDraftDelta(intent);
  if (createHash("sha256").update(canonicalJsonStringify(priorDocument)).digest("hex") !== prior.digest
    || prior.generation !== priorDocument.sessionGeneration || prior.revision !== priorDocument.revision) fail("profile-incomplete-prior-changed");
  const root = join(locator.stateRoot, "profiles", operation.profileId), registryPath = join(locator.stateRoot, "machine", "profiles.json");
  assertIncompleteDraftSources(locator, intent, root, binding);
  const currentDocument = readProfileEvidence(registryPath, ProfileRegistryDocumentSchema);
  const operationPath = join(locator.stateRoot, "machine", "operations", `${operation.operationId}.json`);
  const operationPresent = lstatMaybe(operationPath) !== undefined;
  if (operationPresent && canonicalJsonStringify(readProfileEvidence(operationPath, SignUpOperationSchema)) !== canonicalJsonStringify(operation)) fail("profile-incomplete-operation-changed");
  const isPrior = canonicalJsonStringify(currentDocument) === canonicalJsonStringify(priorDocument), isNext = canonicalJsonStringify(currentDocument) === canonicalJsonStringify(document);
  if (!isPrior && !isNext || !operationPresent && !isPrior) fail("profile-incomplete-reclassification-order-invalid");
  const current = readStrict(join(control, "profile-registry.json"), ProfileContinuitySchema);
  const next = profileRegistryWitness(locator.installationId, registryPath, currentDocument);
  if (canonicalJsonStringify(current) !== canonicalJsonStringify(prior) && (!isNext || !operationPresent || canonicalJsonStringify(current) !== canonicalJsonStringify(next))) fail("profile-incomplete-control-changed");
  return () => {
    const revalidate = () => { prepareIncompleteProfileDraft(control, locator, intent); };
    revalidate(); if (!operationPresent) atomicJson(operationPath, operation);
    revalidate(); if (isPrior) prepareRegistryWrite(locator, currentDocument, document, "profile-incomplete-reclassified")();
    revalidate(); atomicJson(join(control, "profile-registry.json"), profileRegistryWitness(locator.installationId, registryPath, document));
    revalidate(); unlinkSync(join(control, "profile-publication.json")); fsyncPath(control);
  };
}

type AbortDraft = Extract<z.infer<typeof ProfilePublicationSchema> | z.infer<typeof StoppedPublicationSchema>, { kind: "draft-abort" }>;
type DraftAbort = NonNullable<NonNullable<AbortDraft["capture"]["operation"]["onboarding"]>["abort"]>;

function assertErasedDraftCredential({ installationId, operation, abort, headFile }: Readonly<{
  installationId: string; operation: SignUpOperation; abort: DraftAbort;
  headFile: NonNullable<ReturnType<typeof readPrivateFile>>;
}>): void {
  const reading = canonicalCredentialHeadReading(CanonicalCredentialHeadSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(headFile.bytes))), "unread");
  if (!("head" in reading) || reading.state !== "erased") fail("profile-draft-abort-head-changed");
  const head = reading.head;
  if (head.installationId !== installationId || head.profileId !== operation.profileId
    || head.key.installationId !== head.installationId || head.key.profileId !== head.profileId || head.key.keyId !== operation.credentials.keyId
    || head.operationId !== abort.operationId || head.generation !== abort.generation) fail("profile-draft-abort-head-changed");
}

const erasedHeadWitness = (file: NonNullable<ReturnType<typeof readPrivateFile>>) =>
  ({ ...fileIdentityObservation(file.identity, { preserveSafeNumbers: true }), digest: createHash("sha256").update(file.bytes).digest("hex") });

export function stoppedLoginErasedHead(locator: InstallationLocator, operation: SignUpOperation) {
  const abort = operation.onboarding?.abort;
  if (operation.phase !== "applying" || operation.workspace || operation.credentials.phase !== "ready"
    || abort === undefined || abort.generation !== operation.credentials.generation + 1 || operation.onboarding?.finish
    || operation.onboarding?.attempts.some(attempt => attempt.providerClosedAt === undefined)) fail("profile-draft-abort-invalid");
  const path = join(locator.stateRoot, "machine", "credential-keys", `${operation.profileId}.json`);
  const headFile = readPrivateFile(path, { label: "lock", maxBytes: 25 * 1024 * 1024 });
  if (headFile === undefined) fail("profile-draft-abort-head-changed");
  assertErasedDraftCredential({ installationId: locator.installationId, operation, abort, headFile });
  credentialKeyCustody.assertAbsent({ installationId: locator.installationId, profileId: operation.profileId, keyId: operation.credentials.keyId });
  return erasedHeadWitness(headFile);
}

function readDraftErasure(locator: InstallationLocator, capture: AbortDraft["capture"], { root, headPath, abort }: Readonly<{
  root: string; headPath: string; abort: DraftAbort;
}>) {
  const { operation } = capture;
  const headFile = capture.head === undefined ? undefined : readPrivateFile(headPath, { label: "lock", maxBytes: 25 * 1024 * 1024 });
  if (capture.head === undefined) {
    if (operation.credentials.phase !== "planned" || operation.onboarding?.attempts.length !== 0 || capture.membership.length !== 0 || capture.databases.length !== 0
      || lstatMaybe(root) || lstatMaybe(headPath)) fail("profile-draft-abort-uninitialized-source-changed");
  } else if (headFile === undefined) {
    if (lstatMaybe(root)) fail("profile-draft-abort-head-changed");
  } else {
    if (canonicalJsonStringify(erasedHeadWitness(headFile)) !== canonicalJsonStringify(capture.head)) fail("profile-draft-abort-head-changed");
    assertErasedDraftCredential({ installationId: locator.installationId, operation, abort, headFile });
  }
  credentialKeyCustody.assertAbsent({ installationId: locator.installationId, profileId: operation.profileId, keyId: operation.credentials.keyId });
  return headFile;
}

function assertDraftAbortRoot(root: string, capture: AbortDraft["capture"]): void {
  const remaining = unpublishedDraftAbortMembership(root);
  for (const entry of remaining) {
    const original = capture.membership.find(prior => prior.path === entry.path);
    if (original === undefined || !sameDirectory(original, entry) || original.mode !== entry.mode
      || original.directory !== entry.directory || !entry.directory && (original.size !== entry.size || original.modified !== entry.modified || original.changed !== entry.changed)) fail("profile-draft-abort-membership-changed");
  }
  for (const database of profileAuthorityFileWitnesses(root)) if (database.file !== undefined
    && canonicalJsonStringify(database) !== canonicalJsonStringify(capture.databases.find(file => file.suffix === database.suffix))) fail("profile-draft-abort-database-changed");
  if (lstatMaybe(join(root, "credentials", "protected.json")) || lstatMaybe(join(root, "credentials", "chatgpt-account.json"))) fail("profile-draft-abort-credentials-remain");
}

type AbortSource = Readonly<{ document: ProfileRegistryDocument | z.infer<typeof StoppedRegistryV5Schema>; witness: z.infer<typeof ProfileContinuitySchema> }>;

function requireDraftAbort(locator: InstallationLocator, document: AbortSource["document"], intent: AbortDraft): DraftAbort {
  const { operation } = intent.capture, abort = operation.onboarding?.abort;
  if (intent.installationId !== locator.installationId || operation.phase !== "applying" || abort === undefined
    || operation.onboarding?.finish !== undefined || operation.onboarding?.attempts.some(attempt => attempt.providerClosedAt === undefined)
    || document.activeProfileId !== null || document.profiles.some(row => row.profileId === operation.profileId)) fail("profile-draft-abort-invalid");
  return abort;
}

function assertDraftAbortOrder({ operationPath, operation, schema, operationPresent, erasureStarted }: Readonly<{
  operationPath: string; operation: AbortDraft["capture"]["operation"]; schema: typeof StoppedOperationV5Schema | undefined;
  operationPresent: boolean; erasureStarted: boolean;
}>): void {
  if (operationPresent
    && canonicalJsonStringify(readProfileEvidence<z.infer<typeof SignUpOperationSchema>>(
      operationPath, schema?.options[0] ?? SignUpOperationSchema,
    )) !== canonicalJsonStringify(operation)
    || erasureStarted && !operationPresent) fail("profile-draft-abort-order-invalid");
}

export function prepareUnpublishedDraftAbort(control: string, locator: InstallationLocator,
  { document, witness }: AbortSource, intent: AbortDraft): () => void {
  const { capture, prior } = intent, operation = capture.operation;
  const schema = document.schemaVersion === 5 ? StoppedOperationV5Schema : undefined;
  if (schema && !prior.operations.some(row => row.operationId === operation.operationId
    && row.digest === createHash("sha256").update(canonicalJsonStringify(operation)).digest("hex"))) fail("profile-draft-abort-control-changed");
  const abort = requireDraftAbort(locator, document, intent);
  const root = join(locator.stateRoot, "profiles", operation.profileId), operationPath = join(locator.stateRoot, "machine", "operations", `${operation.operationId}.json`),
    headPath = join(locator.stateRoot, "machine", "credential-keys", `${operation.profileId}.json`);
  const headFile = readDraftErasure(locator, capture, { root, headPath, abort });
  if (lstatMaybe(join(locator.stateRoot, "machine", "credential-operations", `${operation.profileId}.json`))
    || lstatMaybe(join(locator.stateRoot, "machine", "duo-credentials", `${operation.profileId}.json`))) fail("profile-draft-abort-credential-operation-pending");
  const current = profileRegistryWitness(locator.installationId, join(locator.stateRoot, "machine", "profiles.json"), document, schema);
  const others = (value: typeof current) => ({ ...value, operations: value.operations.filter(row => row.operationId !== operation.operationId) });
  if (canonicalJsonStringify(others(current)) !== canonicalJsonStringify(others(prior))
    || canonicalJsonStringify(witness) !== canonicalJsonStringify(prior) && canonicalJsonStringify(witness) !== canonicalJsonStringify(current)) fail("profile-draft-abort-control-changed");
  const operationPresent = lstatMaybe(operationPath) !== undefined, rootPresent = lstatMaybe(root) !== undefined;
  assertDraftAbortOrder({ operationPath, operation, schema, operationPresent,
    erasureStarted: rootPresent || (schema !== undefined && headFile !== undefined) });
  if (rootPresent) assertDraftAbortRoot(root, capture);
  return () => {
    if (rootPresent) { rmSync(root, { recursive: true }); fsyncPath(dirname(root)); }
    if (headFile !== undefined) { unlinkSync(headPath); fsyncPath(dirname(headPath)); }
    if (operationPresent) { unlinkSync(operationPath); fsyncPath(dirname(operationPath)); }
    atomicJson(join(control, "profile-registry.json"), profileRegistryWitness(locator.installationId, join(locator.stateRoot, "machine", "profiles.json"), document, schema));
    unlinkSync(join(control, "profile-publication.json")); fsyncPath(control);
  };
}

type DraftLease = Parameters<RuntimeAdmission["stopped"]["readIncompleteProfileRegistration"]>[0];

type DraftPublication = Readonly<{
  control: string;
  resolvedLocator: InstallationLocator;
  mode: InstallationMode;
  assertHeld(): void;
  assertRuntimeAvailable(): void;
  assertAbortLocator(): void;
  readRegistry(recoverPublication?: boolean): ProfileRegistryDocument;
  mutate: InstallationMutation;
}>;

function reclassifyDraft({ control, resolvedLocator: locator, mode, assertHeld, readRegistry, mutate }: DraftPublication,
  profile: RuntimeAdmission, owner: DraftLease): void {
  mutate(() => {
    assertHeld();
    if (mode !== "exclusive") fail("profile-incomplete-stopped-authority-required");
    const before = readRegistry(), capture = requireRuntimeAdmission(profile).stopped.readIncompleteProfileRegistration(owner);
    const prior = readStrict(join(control, "profile-registry.json"), ProfileContinuitySchema);
    const intent = ProfilePublicationSchema.parse({ kind: "incomplete-profile-draft", schemaVersion: 1, installationId: locator.installationId, prior, capture,
      priorDocument: before, document: advanceProfileRegistryDocument(before, { profiles: before.profiles.filter(row => row.profileId !== capture.operation.profileId), activeProfileId: before.activeProfileId === capture.operation.profileId ? null : before.activeProfileId,
        sessionGeneration: before.sessionGeneration + 1 }) });
    if (intent.kind !== "incomplete-profile-draft") fail("profile-incomplete-reclassification-invalid");
    if (canonicalJsonStringify(profile.stopped.readIncompleteProfileRegistration(owner, capture.operation)) !== canonicalJsonStringify(capture)) fail("profile-incomplete-source-changed");
    atomicJson(join(control, "profile-publication.json"), intent);
    prepareIncompleteProfileDraft(control, locator, intent)();
    readRegistry(false); assertHeld();
  });
}
function resumeIncompleteProfileDraft({ control, resolvedLocator: locator, mutate, assertHeld, readRegistry }: DraftPublication,
  profileId: string, assertStopped: () => void): boolean {
  return mutate(() => {
    assertStopped();
    const path = join(control, "profile-publication.json");
    if (lstatMaybe(path) === undefined) return false;
    const intent = readStrict(path, ProfilePublicationSchema);
    if (intent.kind !== "incomplete-profile-draft" || intent.capture.operation.profileId !== z.uuid().parse(profileId)) fail("profile-incomplete-publication-owner-mismatch");
    prepareIncompleteProfileDraft(control, locator, intent)();
    readRegistry(false); assertHeld();
    return true;
  });
}
function abortUnpublishedProfile({ control, resolvedLocator: locator, mutate, assertHeld, assertRuntimeAvailable, assertAbortLocator, readRegistry }: DraftPublication,
  input: z.infer<typeof SignUpOperationSchema>, head?: z.infer<typeof CanonicalCredentialPublicationSourceSchema.shape.head>) {
  return mutate(() => {
    assertHeld(); assertRuntimeAvailable();
    assertAbortLocator();
    const operation = SignUpOperationSchema.parse(input), document = readRegistry(), intentPath = join(control, "profile-publication.json"),
      prior = readStrict(join(control, "profile-registry.json"), ProfileContinuitySchema);
    let intent = lstatMaybe(intentPath) ? readStrict(intentPath, ProfilePublicationSchema) : undefined;
    if (intent === undefined) {
      if (head === undefined) {
        const original = readProfileEvidence(join(locator.stateRoot, "machine", "operations", `${operation.operationId}.json`), SignUpOperationSchema);
        if (canonicalJsonStringify(original) !== canonicalJsonStringify(operation) || operation.onboarding?.abort === undefined) fail("profile-draft-abort-operation-changed");
        if (operation.credentials.phase !== "planned" || lstatMaybe(join(locator.stateRoot, "profiles", operation.profileId))) return false;
      }
      const root = join(locator.stateRoot, "profiles", operation.profileId);
      if (head !== undefined) assertCanonicalProfileBinding(join(root, "state.db"), { installationId: locator.installationId, profileId: operation.profileId });
      intent = ProfilePublicationSchema.parse({ kind: "draft-abort", schemaVersion: 1, installationId: locator.installationId, prior,
        capture: { operation, head, membership: head === undefined ? [] : unpublishedDraftAbortMembership(root), databases: head === undefined ? [] : profileAuthorityFileWitnesses(root) } });
      if (intent.kind !== "draft-abort") fail("profile-draft-abort-kind-invalid");
      prepareUnpublishedDraftAbort(control, locator, { document, witness: prior }, intent);
      atomicJson(intentPath, intent);
    }
    if (intent.kind !== "draft-abort" || canonicalJsonStringify(intent.capture.operation) !== canonicalJsonStringify(operation)) fail("profile-draft-abort-operation-changed");
    prepareUnpublishedDraftAbort(control, locator, { document, witness: prior }, intent)();
    readRegistry(false); assertHeld(); return true;
  });
}

export function createProfileDraftPublication(ports: DraftPublication) {
  return {
    reclassifyDraft: (profile: RuntimeAdmission, owner: DraftLease) => reclassifyDraft(ports, profile, owner),
    resumeIncompleteProfileDraft: (profileId: string, assertStopped: () => void) => resumeIncompleteProfileDraft(ports, profileId, assertStopped),
    abortUnpublishedProfile: (input: z.infer<typeof SignUpOperationSchema>, head?: z.infer<typeof CanonicalCredentialPublicationSourceSchema.shape.head>) =>
      abortUnpublishedProfile(ports, input, head),
  };
}
