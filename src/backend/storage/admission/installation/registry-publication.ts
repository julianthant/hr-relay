import { createHash, randomUUID } from "node:crypto";
import { unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { firstDuoProof, firstDuoOperationDigest, firstDuoSelectionMatches, ProfileOperationSchema, ProfileRegistryDocumentSchema, SignUpOperationSchema, type ProfileOperation,
  type ProfileRegistryDocument, type ProfileSelectionChangeReason } from "../../../../models/profiles/profile.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { PrivateFileLock } from "../../configuration/credential-safe-file.js";
import { appendProfileSelectionChange } from "../../events/local-debug-log.js";
import { createPrivateDirectory, fsyncPath } from "../../private-path.js";
import { lstatMaybe } from "../process-root.js";
import { atomicJson, fail, privateDirectory, privateFile, readProfileEvidence, readStrict } from "./control-files.js";
import type { InstallationMutation } from "./installation-types.js";
import type { InstallationLocator } from "./locator-records.js";
import { ProfileContinuitySchema, StoppedOperationV5Schema } from "./profile-control-formats.js";
import { ProfilePublicationSchema, StoppedPublicationSchema, profileRegistryWitness, readProfileOperations } from "./profile-registry-evidence.js";

export function prepareRegistryWrite(locator: InstallationLocator, before: ProfileRegistryDocument, document: ProfileRegistryDocument,
  reason: ProfileSelectionChangeReason): () => void {
  const changed = before.activeProfileId !== document.activeProfileId;
  const change = { stateRoot: locator.stateRoot, reason, oldGeneration: before.sessionGeneration, newGeneration: document.sessionGeneration };
  if (changed) appendProfileSelectionChange({ ...change, now: systemClock.now(), phase: "started" });
  return () => {
    atomicJson(join(locator.stateRoot, "machine", "profiles.json"), document);
    if (changed) appendProfileSelectionChange({ ...change, now: systemClock.now(), phase: "settled" });
  };
}

type RegistryIntent = Extract<z.infer<typeof ProfilePublicationSchema> | z.infer<typeof StoppedPublicationSchema>, { kind: "profile" }>;

function assertProfileRegistryPublicationDocument(locator: InstallationLocator,
  intent: RegistryIntent): void {
  const { prior, document } = intent;
  if (intent.installationId !== locator.installationId || prior.installationId !== locator.installationId
    || document.installationId !== locator.installationId) fail("profile-registry-publication-conflict");
  if (intent.operation === undefined) {
    if (document.revision !== prior.revision + 1 || document.sessionGeneration < prior.generation) fail("profile-registry-publication-conflict");
  } else if (document.revision !== prior.revision || document.sessionGeneration !== prior.generation
    || createHash("sha256").update(canonicalJsonStringify(document)).digest("hex") !== prior.digest) fail("profile-operation-publication-uncertain");
}

type PublishedWrite = Extract<NonNullable<RegistryIntent["operation"]>, { kind: "write" }>["operation"];

function assertPublishedWrite(locator: InstallationLocator, intent: RegistryIntent, entry: PublishedWrite, operationPath: string): void {
  const { document } = intent;
  const schema = document.schemaVersion === 5 ? StoppedOperationV5Schema : ProfileOperationSchema;
  if (entry.kind === "sign-up" && !intent.prior.operations.some(row => row.operationId === entry.operationId)) {
    if (document.schemaVersion === 5) fail("profile-login-upgrade-personal-signup-pending");
    assertSetupAvailable(locator.stateRoot, document, entry);
  }
  if (canonicalJsonStringify(readProfileEvidence<ProfileOperation>(operationPath, schema)) !== canonicalJsonStringify(entry)) fail("profile-operation-publication-uncertain");
}

function assertPublishedOperation(locator: InstallationLocator, intent: RegistryIntent, published: z.infer<typeof ProfileContinuitySchema>) {
  const { document } = intent;
  if (intent.operation !== undefined) {
    const mutation = intent.operation;
    const operationId = mutation.kind === "write" ? mutation.operation.operationId : mutation.operationId;
    const others = (rows: typeof published.operations) => rows.filter(row => row.operationId !== operationId);
    if (canonicalJsonStringify(others(published.operations)) !== canonicalJsonStringify(others(intent.prior.operations))) fail("profile-operation-publication-uncertain");
    const operationPath = join(locator.stateRoot, "machine", "operations", `${operationId}.json`);
    if (mutation.kind === "write") assertPublishedWrite(locator, intent, mutation.operation, operationPath);
    else if (lstatMaybe(operationPath) || document.schemaVersion === 5 && !intent.prior.operations.some(row => row.operationId === operationId)) fail("profile-operation-publication-uncertain");
  } else if (canonicalJsonStringify(published.operations) !== canonicalJsonStringify(intent.prior.operations)) fail("profile-operation-publication-uncertain");
}

export function prepareProfileRegistryPublication({ control, resolvedLocator: locator, path, document, witness, intent }: Readonly<{
  control: string; resolvedLocator: InstallationLocator; path: string; document: RegistryIntent["document"];
  witness: z.infer<typeof ProfileContinuitySchema>; intent: RegistryIntent;
}>): () => void {
  assertProfileRegistryPublicationDocument(locator, intent);
  if (intent.installationId !== locator.installationId || canonicalJsonStringify(intent.document) !== canonicalJsonStringify(document)) fail("profile-registry-publication-uncertain");
  const schema = document.schemaVersion === 5 ? StoppedOperationV5Schema : ProfileOperationSchema;
  const published = profileRegistryWitness(locator.installationId, path, document, schema);
  assertPublishedOperation(locator, intent, published);
  if (canonicalJsonStringify(intent.prior) !== canonicalJsonStringify(witness)
    && canonicalJsonStringify(published) !== canonicalJsonStringify(witness)) fail("profile-registry-publication-uncertain");
  return () => {
    atomicJson(join(control, "profile-registry.json"), published);
    unlinkSync(join(control, "profile-publication.json")); fsyncPath(control);
  };
}

type SignUpOperation = z.infer<typeof SignUpOperationSchema>;
type NewSignUp = Omit<SignUpOperation, "operationId" | "profileId" | "commandId" | "writeId" | "schemaVersion" | "kind" | "phase" | "onboarding" | "credentials">;
type RegistryPublicationPorts = Readonly<{
  control: string;
  mode: "shared" | "exclusive";
  resolvedLocator: InstallationLocator;
  mutate: InstallationMutation;
  assertMutationHeld(held: PrivateFileLock): void;
  assertCurrentLocator(): void;
  readCurrentRegistry(): ProfileRegistryDocument;
}>;
type RegistryMutation = Readonly<{ document: ProfileRegistryDocument; held: PrivateFileLock; assertCurrent(): void }>;

function stableSignUp(operation: SignUpOperation) {
  return { operationId: operation.operationId, profileId: operation.profileId,
    commandId: operation.commandId, writeId: operation.writeId, firstName: operation.firstName ?? null,
    lastName: operation.lastName ?? null, createdAt: operation.createdAt, commandFingerprint: operation.commandFingerprint,
    workspace: operation.workspace ?? null,
    credentials: { operationId: operation.credentials.operationId, keyId: operation.credentials.keyId, generation: operation.credentials.generation } };
}

function assertSignUpUnchanged(before: SignUpOperation, input: SignUpOperation): void {
  if (canonicalJsonStringify(stableSignUp(before)) !== canonicalJsonStringify(stableSignUp(input))
    || before.expectedRevision !== undefined && before.expectedRevision !== input.expectedRevision
    || before.credentials.phase === "ready" && (input.credentials.phase !== "ready" || input.credentials.protectedRevision !== before.credentials.protectedRevision)
    || before.onboarding?.abort !== undefined && canonicalJsonStringify(input.onboarding?.abort) !== canonicalJsonStringify(before.onboarding.abort)
    || before.onboarding?.finish !== undefined && canonicalJsonStringify(input.onboarding?.finish) !== canonicalJsonStringify(before.onboarding.finish)) fail("profile-signup-intent-changed");
}

export function assertSetupAvailable(stateRoot: string, document: ProfileRegistryDocument, completing?: SignUpOperation): void {
  if (document.profiles.some(row => row.profileId !== completing?.profileId)
    || readProfileOperations(stateRoot, ProfileOperationSchema).some(row => row.operationId !== completing?.operationId
      && (row.kind === "sign-up" || completing?.workspace && (row.kind !== "logout" || row.phase !== "complete")))) {
    fail("profile-already-set-up");
  }
}

function assertNewProfileOperation(document: ProfileRegistryDocument, input: ProfileOperation, creating: boolean): void {
  if (input.kind === "sign-up" && !creating) fail("profile-signup-intent-unissued");
  if (input.kind === "logout" && !document.profiles.some(row => row.profileId === input.profileId)) fail("profile-logout-unregistered");
  if (input.kind === "duo-reenrol" && (input.commit !== undefined || input.abort !== undefined || input.draft.attempts.length !== 0
    || !document.profiles.some(row => row.profileId === input.profileId && row.lifecycle === "ready"
      && (input.first === undefined ? row.duoState === "ready" : row.registration.workspace && row.duoState === "not-set-up"
        && document.activeProfileId === input.profileId && document.sessionGeneration === input.first.epoch)))) fail("profile-duo-reenrol-unissued");
}

function assertProfileOperation(stateRoot: string, document: ProfileRegistryDocument, input: ProfileOperation, creating: boolean): void {
  const path = join(stateRoot, "machine", "operations", `${input.operationId}.json`);
  if (!lstatMaybe(path)) {
    assertNewProfileOperation(document, input, creating);
    if (creating && input.kind === "sign-up") assertSetupAvailable(stateRoot, document, input);
    return;
  }
  const before = readStrict(path, ProfileOperationSchema);
  if (before.kind !== input.kind || before.profileId !== input.profileId) fail("profile-operation-identity-mismatch");
  if (before.kind === "sign-up" && input.kind === "sign-up") {
    assertSignUpUnchanged(before, input);
    if (!before.onboarding?.finish && input.onboarding?.finish) assertSetupAvailable(stateRoot, document, input);
  }
  if (before.kind === "duo-reenrol" && input.kind === "duo-reenrol") assertDuoOperationUnchanged(before, input);
}

type DuoOperation = Extract<ProfileOperation, { kind: "duo-reenrol" }>;
function assertDuoOperationUnchanged(before: DuoOperation, input: DuoOperation): void {
  if (canonicalJsonStringify(before.first ?? null) !== canonicalJsonStringify(input.first ?? null)
    || before.createdAt !== input.createdAt || before.draft.accountId !== input.draft.accountId || before.draft.generation !== input.draft.generation
    || before.commit !== undefined && canonicalJsonStringify(input.commit) !== canonicalJsonStringify(before.commit)
    || before.abort !== undefined && canonicalJsonStringify(input.abort) !== canonicalJsonStringify(before.abort)) fail("profile-duo-reenrol-intent-changed");
}

function retainedRegistration({ lifecycle: _lifecycle, firstName: _firstName, lastName: _lastName,
  initials: _initials, timekeeperName: _timekeeperName, timekeeperInitials: _timekeeperInitials, ...retained }: ProfileRegistryDocument["profiles"][number]) {
  return retained;
}

function assertFirstDuoPublication(stateRoot: string, before: ProfileRegistryDocument, profileId: string, stopped: boolean): void {
  const operations = readProfileOperations(stateRoot, ProfileOperationSchema).filter(entry => entry.kind === "duo-reenrol" && entry.profileId === profileId);
  const operation = operations[0];
  if (operations.length !== 1 || operation?.kind !== "duo-reenrol" || !operation.first || !operation.commit
    || !firstDuoSelectionMatches(before, operation, stopped)
    || operation.commit.retireIds.length !== 0 || operation.commit.stagedIds.length !== 1) fail("profile-duo-publication-unproved");
  const proof = firstDuoProof(operation.draft);
  if (operation.commit.first?.proofDigest !== proof.proofDigest || operation.commit.stagedIds[0] !== proof.credentialId) fail("profile-duo-publication-unproved");
}

function assertRetainedProfiles(stateRoot: string, before: ProfileRegistryDocument, document: ProfileRegistryDocument, stopped: boolean): void {
  if (document.profiles.length !== before.profiles.length || document.profiles.some(row => {
    const original = before.profiles.find(prior => prior.profileId === row.profileId);
    if (original === undefined) return true;
    const prior = { ...original };
    const next = row;
    if (prior.registration.workspace && prior.duoState === "not-set-up" && next.duoState === "ready") {
      assertFirstDuoPublication(stateRoot, before, row.profileId, stopped);
      prior.duoState = "ready";
    }
    return canonicalJsonStringify(retainedRegistration(next)) !== canonicalJsonStringify(retainedRegistration(prior));
  })) fail("profile-registry-registration-required");
}

function retirementEvidence(stateRoot: string, before: ProfileRegistryDocument, next: ProfileRegistryDocument,
  reason: ProfileSelectionChangeReason): string | undefined {
  const retained = before.sessionGeneration === next.sessionGeneration && before.activeProfileId === next.activeProfileId
    ? before.retiredFirstDuo : undefined;
  if (next.retiredFirstDuo !== retained) fail("profile-duo-retirement-conflict");
  if (reason !== "profile-startup-held" || before.activeProfileId === null || next.activeProfileId !== null
    || next.sessionGeneration !== before.sessionGeneration + 1) return retained;
  const operations = readProfileOperations(stateRoot, ProfileOperationSchema).filter(entry => entry.kind === "duo-reenrol" && entry.profileId === before.activeProfileId);
  const operation = operations[0];
  return operations.length === 1 && operation?.kind === "duo-reenrol" && operation.commit !== undefined
    && firstDuoSelectionMatches(before, operation, false) ? firstDuoOperationDigest(operation) : undefined;
}

type RegistryPublicationScope = (callback: (state: RegistryMutation) => void) => void;
type RegistryPublication = Readonly<{
  withRegistryMutation: RegistryPublicationScope;
  publishProfileRegistry(expected: ProfileRegistryDocument | undefined, document: ProfileRegistryDocument, reason?: ProfileSelectionChangeReason): void;
  beginProfileSignUp(fields: NewSignUp): SignUpOperation;
  publishProfileOperation(input: ProfileOperation | string): void;
}>;

class RegistryPublisher implements RegistryPublication {
  constructor(readonly ports: RegistryPublicationPorts) {}

  withRegistryMutation: RegistryPublicationScope = callback => {
    this.ports.mutate(held => {
      const assertCurrent = () => this.ports.assertMutationHeld(held);
      assertCurrent();
      this.ports.assertCurrentLocator();
      const document = this.ports.readCurrentRegistry();
      callback({ document, held, assertCurrent });
    });
  };

  publishProfileRegistry = (expected: ProfileRegistryDocument | undefined, document: ProfileRegistryDocument,
    reason: ProfileSelectionChangeReason = "profile-registry-published"): void => {
    const { control, resolvedLocator: locator } = this.ports;
    this.withRegistryMutation(({ document: before, assertCurrent }) => {
      const intentPath = join(control, "profile-publication.json");
      if (lstatMaybe(intentPath)) fail("profile-publication-pending");
      if (reason === "profile-startup-held" && this.ports.mode !== "exclusive") fail("profile-duo-retirement-exclusive-required");
      const retired = retirementEvidence(locator.stateRoot, before, document, reason);
      const next = ProfileRegistryDocumentSchema.parse({ ...document, ...(retired === undefined ? {} : { retiredFirstDuo: retired }) });
      assertRetainedProfiles(locator.stateRoot, before, next, this.ports.mode === "exclusive");
      if (expected !== undefined && canonicalJsonStringify(before) !== canonicalJsonStringify(expected)
        || next.installationId !== before.installationId || next.revision !== before.revision + 1
        || next.sessionGeneration < before.sessionGeneration) fail("profile-registry-publication-conflict");
      const prior = readStrict(join(control, "profile-registry.json"), ProfileContinuitySchema);
      const publish = prepareRegistryWrite(locator, before, next, reason);
      assertCurrent(); atomicJson(intentPath, { kind: "profile", schemaVersion: 1, installationId: locator.installationId, prior, document: next });
      const path = join(locator.stateRoot, "machine", "profiles.json");
      assertCurrent(); publish();
      assertCurrent(); atomicJson(join(control, "profile-registry.json"), profileRegistryWitness(locator.installationId, path, next));
      assertCurrent(); unlinkSync(intentPath); fsyncPath(control);
    });
  };

  beginProfileSignUp = (fields: NewSignUp): SignUpOperation => {
    const profileId = randomUUID(), operationId = randomUUID();
    const operation = SignUpOperationSchema.parse({ ...fields, schemaVersion: 2, kind: "sign-up", phase: "applying",
      operationId, profileId, commandId: randomUUID(), writeId: randomUUID(),
      credentials: { operationId, keyId: randomUUID(), generation: 1, phase: "planned" },
      ...(fields.workspace ? {} : { onboarding: { accountId: randomUUID(), generation: 1, attempts: [] } }) });
    this.#publishOperation(operation, true);
    return operation;
  };

  publishProfileOperation = (input: ProfileOperation | string): void => { this.#publishOperation(input, false); };

  #publishOperation(input: ProfileOperation | string, creating: boolean): void {
    const { control, resolvedLocator: locator } = this.ports;
    this.withRegistryMutation(({ document, assertCurrent }) => {
      if (lstatMaybe(join(control, "profile-publication.json"))) fail("profile-publication-pending");
      const directory = join(locator.stateRoot, "machine", "operations");
      if (typeof input !== "string") assertProfileOperation(locator.stateRoot, document, input, creating);
      const operation = typeof input === "string" ? { kind: "delete" as const, operationId: z.uuid().parse(input) }
        : { kind: "write" as const, operation: ProfileOperationSchema.parse(input) };
      const prior = readStrict(join(control, "profile-registry.json"), ProfileContinuitySchema);
      assertCurrent(); atomicJson(join(control, "profile-publication.json"), { kind: "profile", schemaVersion: 1, installationId: locator.installationId, prior, document, operation });
      if (!lstatMaybe(directory)) { assertCurrent(); createPrivateDirectory(directory, { mode: 0o700 }); fsyncPath(dirname(directory)); }
      privateDirectory(directory);
      const id = operation.kind === "write" ? operation.operation.operationId : operation.operationId, path = join(directory, `${id}.json`);
      assertCurrent();
      if (operation.kind === "write") atomicJson(path, operation.operation);
      else if (lstatMaybe(path)) { privateFile(path); unlinkSync(path); fsyncPath(directory); }
      assertCurrent(); atomicJson(join(control, "profile-registry.json"), profileRegistryWitness(locator.installationId, join(locator.stateRoot, "machine", "profiles.json"), document));
      assertCurrent(); unlinkSync(join(control, "profile-publication.json")); fsyncPath(control);
    });
  }
}

export function createRegistryPublication(ports: RegistryPublicationPorts): RegistryPublication {
  const publisher = new RegistryPublisher(ports);
  return {
    withRegistryMutation: publisher.withRegistryMutation,
    publishProfileRegistry: publisher.publishProfileRegistry,
    beginProfileSignUp: publisher.beginProfileSignUp,
    publishProfileOperation: publisher.publishProfileOperation,
  };
}
export function retirePublishedWorkspace(
  source: Readonly<Omit<Parameters<typeof prepareProfileRegistryPublication>[0], "intent"> & { publicationPath: string }>,
  operationId: string, assertStopped: () => void): void {
  const { resolvedLocator: locator, document, witness, publicationPath } = source;
  const intent = ProfilePublicationSchema.parse({ kind: "profile", schemaVersion: 1, installationId: locator.installationId,
    prior: witness, document, operation: { kind: "delete", operationId } });
  if (intent.kind !== "profile" || Buffer.byteLength(JSON.stringify(intent)) + 1 > 1_048_576) throw new Error("profile-startup-workspace-publication-invalid");
  const operationPath = join(locator.stateRoot, "machine", "operations", `${operationId}.json`);
  assertStopped();
  atomicJson(publicationPath, intent);
  assertStopped();
  unlinkSync(operationPath);
  fsyncPath(dirname(operationPath));
  const settle = prepareProfileRegistryPublication({ ...source, intent });
  assertStopped();
  settle();
}
