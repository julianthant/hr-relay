import { createHash } from "node:crypto";
import { join } from "node:path";
import type { z } from "zod";
import type { ProfileRegistryDocument } from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { PrivateFileLock } from "../../configuration/credential-safe-file.js";
import { lstatMaybe } from "../process-root.js";
import { readAccountDeletionIntent } from "./account-deletion-intent.js";
import { fail, privateFile, readProfileEvidence } from "./control-files.js";
import type { InstallationLocator } from "./locator-records.js";
import { ProfilePublicationSchema, profileRegistryWitness, readProfilePublicationSource } from "./profile-registry-evidence.js";

type PublicationIntent = z.infer<typeof ProfilePublicationSchema>;
type PublicationSource = ReturnType<typeof readProfilePublicationSource>;
type RegistryReplay = Readonly<{
  prepareRegistryPublication(input: Pick<PublicationSource, "path" | "document" | "witness"> & Readonly<{
    control: string; resolvedLocator: InstallationLocator; intent: Extract<PublicationIntent, { kind: "profile" }>;
  }>): () => void;
  assertOnboardingFinish(locator: InstallationLocator, intent: Extract<PublicationIntent, { kind: "onboarding-finish" }>): void;
  prepareIncompleteDraft(control: string, locator: InstallationLocator, intent: Extract<PublicationIntent, { kind: "incomplete-profile-draft" }>): () => void;
}>;

type PublicationRead = Readonly<{
  control: string;
  resolvedLocator: InstallationLocator;
  operationId: string;
  held: PrivateFileLock;
  assertLease(): void;
  assertCurrentLocator(): void;
}>;

class ActiveProfilePublicationRead {
  #active = true;
  readonly #source: PublicationRead;
  readonly #readRegistry: () => ProfileRegistryDocument;

  constructor(source: PublicationRead, readRegistry: () => ProfileRegistryDocument) {
    this.#source = source;
    this.#readRegistry = readRegistry;
  }

  assertHeld(): void {
    if (!this.#active) fail("profile-publication-read-expired");
    this.#source.assertLease(); this.#source.held.assertHeld();
  }

  assertOperation(stateRoot: string, operationId: string): void {
    this.assertHeld();
    if (this.#source.resolvedLocator.stateRoot !== stateRoot || this.#source.operationId !== operationId) fail("credential-key-stage-publication-scope-mismatch");
  }

  read(): ProfileRegistryDocument {
    this.assertHeld();
    this.#source.assertCurrentLocator();
    return this.#readRegistry();
  }

  expire(): void { this.#active = false; }
}

export type ProfilePublicationRead = ActiveProfilePublicationRead;

export function readProfilePublicationRegistry(scope: ProfilePublicationRead): ProfileRegistryDocument {
  if (!(scope instanceof ActiveProfilePublicationRead)) fail("profile-publication-read-unissued");
  return scope.read();
}

function assertPublicationOperation(intent: PublicationIntent, publicationOperationId: string | undefined): void {
  const operationId = intent.kind === "profile" ? intent.operation?.kind === "write" ? intent.operation.operation.operationId : undefined
    : intent.kind === "onboarding-finish" ? intent.operation.operationId : intent.capture.operation.operationId;
  if (publicationOperationId !== undefined && operationId !== publicationOperationId) fail("profile-publication-read-operation-mismatch");
}

function assertDraftAbort(document: ProfileRegistryDocument, intent: Extract<PublicationIntent, { kind: "draft-abort" }>): void {
  const operation = intent.capture.operation;
  if (document.activeProfileId !== null || document.revision !== intent.prior.revision || document.sessionGeneration !== intent.prior.generation
    || createHash("sha256").update(canonicalJsonStringify(document)).digest("hex") !== intent.prior.digest
    || document.profiles.some(row => row.profileId === operation.profileId) || operation.onboarding?.abort === undefined) fail("profile-draft-abort-invalid");
}

function assertProtectedPublication(source: PublicationSource, locator: InstallationLocator, intent: Exclude<PublicationIntent, { kind: "profile" }>): void {
  const { document, path, witness } = source;
  if (intent.installationId !== locator.installationId) fail("profile-publication-installation-mismatch");
  const prior = intent.kind === "draft-abort" ? undefined : intent.priorDocument;
  const next = intent.kind === "draft-abort" ? undefined : intent.document;
  if (prior !== undefined && next !== undefined && canonicalJsonStringify(document) !== canonicalJsonStringify(prior)
    && canonicalJsonStringify(document) !== canonicalJsonStringify(next)) fail("profile-publication-registry-changed");
  const expected = profileRegistryWitness(locator.installationId, path, document);
  if (canonicalJsonStringify(witness) !== canonicalJsonStringify(intent.prior)
    && canonicalJsonStringify(witness) !== canonicalJsonStringify(expected)) fail("profile-publication-control-changed");
}

function readMachineRegistry(replay: RegistryReplay, control: string, locator: InstallationLocator,
  { recoverPublication = true, publicationOperationId }: Readonly<{ recoverPublication?: boolean; publicationOperationId?: string }>): ProfileRegistryDocument {
  const deletion = join(control, "account-deletion.json");
  if (lstatMaybe(deletion) && readAccountDeletionIntent(deletion)?.installationId !== locator.installationId) fail("account-deletion-pending");
  const source = readProfilePublicationSource(control, locator), { path, document, witness, witnessPath } = source;
  const intentPath = join(control, "profile-publication.json");
  if (lstatMaybe(intentPath)) {
    const intent = readProfileEvidence(intentPath, ProfilePublicationSchema);
    assertPublicationOperation(intent, publicationOperationId);
    if (intent.kind === "profile") {
      if (!recoverPublication && publicationOperationId === undefined) fail("profile-registry-publication-pending");
      const finish = replay.prepareRegistryPublication({ control, resolvedLocator: locator, path, document, witness, intent });
      if (recoverPublication) finish();
      return document;
    }
    if (intent.kind === "onboarding-finish") replay.assertOnboardingFinish(locator, intent);
    if (intent.kind === "incomplete-profile-draft") replay.prepareIncompleteDraft(control, locator, intent);
    if (intent.kind === "draft-abort") assertDraftAbort(document, intent);
    assertProtectedPublication(source, locator, intent);
    return document;
  }
  if (canonicalJsonStringify(profileRegistryWitness(locator.installationId, path, document)) !== canonicalJsonStringify(witness)) fail("profile-registry-continuity-mismatch");
  privateFile(witnessPath);
  return document;
}

export function createMachineRegistry(replay: RegistryReplay) {
  return {
    readMachineRegistry: (control: string, locator: InstallationLocator, recoverPublication?: boolean) =>
      readMachineRegistry(replay, control, locator, { recoverPublication }),
    openProfilePublicationRead: (source: PublicationRead): ProfilePublicationRead =>
      new ActiveProfilePublicationRead(source, () => readMachineRegistry(replay, source.control, source.resolvedLocator,
        { recoverPublication: false, publicationOperationId: source.operationId })),
  };
}
