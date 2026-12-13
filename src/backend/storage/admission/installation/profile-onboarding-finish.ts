import { createHash } from "node:crypto";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  ProfileOnboardingCompletionSchema, ProfileRegistryDocumentSchema, ProfileRegistryRowSchema, ProfileVerifierDocumentSchema,
  SignUpOperationSchema, advanceProfileRegistryDocument, assertFinishedProfileOnboarding, deriveProfileNames,
  type ProfileRegistryDocument, type ProfileRegistryRow,
} from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { readPrivateFile, sameDirectory } from "../../configuration/credential-safe-file.js";
import { emailKey, passwordMatches } from "../../configuration/synthetic-verifier.js";
import { createProfileVerifiers, preparedProfileVerifierPepperWitness, verifyPreparedProfileVerifier } from "../../configuration/verifier-store.js";
import { profileAuthorityFileWitnesses } from "../../maintenance/existing-data-backup-files.js";
import { fsyncPath } from "../../private-path.js";
import { assertCanonicalProfileBinding } from "../../sqlite/profile-local-databases.js";
import type { RuntimeAdmission } from "../admission.js";
import { inspectStoppedStore } from "../stopped-store-witness.js";
import { lstatMaybe } from "../process-root.js";
import { atomicJson, fail, readProfileEvidence, readStrict } from "./control-files.js";
import type { InstallationLocator } from "./locator-records.js";
import type { createMachineRegistry, ProfilePublicationRead } from "./machine-registry.js";
import { ProfileContinuitySchema } from "./profile-control-formats.js";
import { ProfilePublicationSchema, profileRegistryWitness } from "./profile-registry-evidence.js";
import { prepareRegistryWrite, type createRegistryPublication } from "./registry-publication.js";

function profileOnboardingCompletion(operation: z.infer<typeof SignUpOperationSchema>) {
  assertFinishedProfileOnboarding(operation);
  const draft = operation.onboarding;
  if (draft?.finish === undefined) fail("profile-onboarding-incomplete");
  const key = draft.attempts.findLast(entry => entry.generation === draft.generation);
  if (key === undefined) fail("profile-onboarding-incomplete");
  return ProfileOnboardingCompletionSchema.parse({ generation: draft.generation, ...draft.finish,
    key: { receiptDigest: createHash("sha256").update(canonicalJsonStringify(key)).digest("hex"),
      confirmation: key.operatorConfirmedAt === undefined ? key.portal?.acceptance : "operator" } });
}

type OnboardingVerifierRow = z.infer<typeof ProfileVerifierDocumentSchema>["profiles"][number];

function matchesOnboardingRelay(relay: NonNullable<z.infer<typeof SignUpOperationSchema>["relay"]>, verifier: OnboardingVerifierRow): boolean {
  return verifier.salt === relay.salt && verifier.passwordVerifier === relay.passwordVerifier
    && verifier.consecutiveFailures === 0 && verifier.lockedUntilMs === undefined;
}

type FinishIntent = Extract<z.infer<typeof ProfilePublicationSchema>, { kind: "onboarding-finish" }>;
type SignUpOperation = z.infer<typeof SignUpOperationSchema>;

function assertOnboardingRegistryDelta(locator: InstallationLocator, intent: FinishIntent,
  added: ProfileRegistryRow, verifier: OnboardingVerifierRow): void {
  const { prior, priorDocument, document, priorVerifiers, verifiers } = intent;
  if (priorDocument.installationId !== locator.installationId || document.installationId !== locator.installationId
    || priorDocument.activeProfileId !== null || priorDocument.revision !== prior.revision || priorDocument.sessionGeneration !== prior.generation
    || createHash("sha256").update(canonicalJsonStringify(priorDocument)).digest("hex") !== prior.digest
    || canonicalJsonStringify(document) !== canonicalJsonStringify(advanceProfileRegistryDocument(priorDocument, { profiles: [...priorDocument.profiles, added] }))
    || canonicalJsonStringify(verifiers) !== canonicalJsonStringify({ ...priorVerifiers, profiles: [...priorVerifiers.profiles, verifier] })) fail("profile-onboarding-finish-invalid");
}

function assertOnboardingProfileFields(added: ProfileRegistryRow, operation: SignUpOperation): void {
  if (added.firstName !== operation.firstName || added.lastName !== operation.lastName || added.createdAt !== operation.createdAt
    || added.lifecycle !== "ready" || added.credentialState !== "saved" || added.duoState !== "ready"
    || added.registration.operationId !== operation.operationId || added.registration.commandId !== operation.commandId
    || added.registration.writeId !== operation.writeId || operation.expectedRevision === undefined
    || added.registration.credentialRevision !== operation.expectedRevision + 1
    || canonicalJsonStringify(added.registration.onboardingCompletion) !== canonicalJsonStringify(profileOnboardingCompletion(operation))) fail("profile-onboarding-finish-invalid");
}

function onboardedProfileEntries(locator: InstallationLocator, intent: FinishIntent) {
  const { operation, priorDocument, document, priorVerifiers, verifiers } = intent;
  const added = document.profiles.filter(row => !priorDocument.profiles.some(prior => prior.profileId === row.profileId));
  const verifier = verifiers.profiles.filter(row => !priorVerifiers.profiles.some(prior => prior.profileId === row.profileId));
  if (intent.installationId !== locator.installationId || operation.phase !== "publishing" || operation.credentials.phase !== "ready"
    || added.length !== 1 || verifier.length !== 1 || added[0]?.profileId !== operation.profileId
    || verifier[0]?.profileId !== operation.profileId) fail("profile-onboarding-finish-invalid");
  assertOnboardingVerifierBinding(added[0], verifier[0], operation, priorVerifiers);
  return { added: added[0], verifier: verifier[0] };
}

function assertOnboardingVerifierBinding(added: ProfileRegistryRow, verifier: OnboardingVerifierRow, operation: SignUpOperation,
  priorVerifiers: z.infer<typeof ProfileVerifierDocumentSchema>): void {
  if (verifier.emailKey !== operation.emailKey || priorVerifiers.profiles.some(row => row.emailKey === operation.emailKey)
    || added.relayEmail !== operation.relay?.email
    || operation.relay !== undefined && !matchesOnboardingRelay(operation.relay, verifier)) fail("profile-onboarding-finish-invalid");
}

export function assertOnboardingFinishPublicationDocument(locator: InstallationLocator, intent: FinishIntent): void {
  const { operation } = intent, { added, verifier } = onboardedProfileEntries(locator, intent);
  assertOnboardingRegistryDelta(locator, intent, added, verifier);
  assertOnboardingProfileFields(added, operation);
  const current = readProfileEvidence(join(locator.stateRoot, "machine", "operations", `${operation.operationId}.json`), SignUpOperationSchema);
  if (canonicalJsonStringify(current) !== canonicalJsonStringify(operation)) fail("profile-onboarding-finish-operation-changed");
  const pepper = readPrivateFile(join(locator.stateRoot, "machine", "profile-pepper"), { label: "lock", maxBytes: 32 });
  if (pepper === undefined || pepper.bytes.length !== 32 || !sameDirectory(pepper.identity, intent.pepper)
    || createHash("sha256").update(pepper.bytes).digest("hex") !== intent.pepper.digest) fail("profile-onboarding-finish-pepper-changed");
  if (operation.relay !== undefined && emailKey(pepper.bytes, operation.relay.email) !== operation.emailKey) fail("profile-onboarding-finish-verifier-changed");
}

function prepareProfileOnboardingFinish(control: string, locator: InstallationLocator,
  intent: FinishIntent, revalidate: () => void): () => void {
  assertOnboardingFinishPublicationDocument(locator, intent);
  const { operation, prior, priorDocument, document, priorVerifiers, verifiers } = intent;
  const root = join(locator.stateRoot, "profiles", operation.profileId), registryPath = join(locator.stateRoot, "machine", "profiles.json"),
    verifierPath = join(locator.stateRoot, "machine", "profile-verifiers.json");
  revalidate(); assertCanonicalProfileBinding(join(root, "state.db"), { installationId: locator.installationId, profileId: operation.profileId });
  if (canonicalJsonStringify(profileAuthorityFileWitnesses(root)) !== canonicalJsonStringify(intent.databases)) fail("profile-onboarding-finish-source-changed");
  const currentVerifiers = readStrict(verifierPath, ProfileVerifierDocumentSchema), currentDocument = readStrict(registryPath, ProfileRegistryDocumentSchema);
  const before = canonicalJsonStringify(currentDocument) === canonicalJsonStringify(priorDocument), after = canonicalJsonStringify(currentDocument) === canonicalJsonStringify(document),
    verifierBefore = canonicalJsonStringify(currentVerifiers) === canonicalJsonStringify(priorVerifiers), verifierAfter = canonicalJsonStringify(currentVerifiers) === canonicalJsonStringify(verifiers);
  if (!before && !after || !verifierBefore && !verifierAfter || after && !verifierAfter) fail("profile-onboarding-finish-order-invalid");
  const continuity = readStrict(join(control, "profile-registry.json"), ProfileContinuitySchema);
  if (canonicalJsonStringify(continuity) !== canonicalJsonStringify(prior)
    && (!after || canonicalJsonStringify(continuity) !== canonicalJsonStringify(profileRegistryWitness(locator.installationId, registryPath, document)))) fail("profile-onboarding-finish-control-changed");
  return () => {
    revalidate();
    inspectStoppedStore({ control, stateRoot: locator.stateRoot, binding: { installationId: locator.installationId, profileId: operation.profileId } }, "enroll");
    revalidate(); if (verifierBefore) atomicJson(verifierPath, verifiers);
    revalidate(); if (before) prepareRegistryWrite(locator, priorDocument, document, "profile-registry-published")();
    revalidate(); atomicJson(join(control, "profile-registry.json"), profileRegistryWitness(locator.installationId, registryPath, document));
    revalidate(); unlinkSync(join(control, "profile-publication.json")); fsyncPath(control);
  };
}

type CapturedRegistration = ReturnType<RuntimeAdmission["profiles"]["readProfileRegistration"]>;
type RegistrationInspection = (scope: ProfilePublicationRead) => CapturedRegistration;
type FinishContext = Readonly<{
  control: string;
  resolvedLocator: InstallationLocator;
  intentPath: string;
  operation: SignUpOperation;
}>;
type FinishPorts = Readonly<{
  control: string;
  resolvedLocator: InstallationLocator;
  assertCurrentLocator(): void;
  openProfilePublicationRead: ReturnType<typeof createMachineRegistry>["openProfilePublicationRead"];
  withRegistryMutation: ReturnType<typeof createRegistryPublication>["withRegistryMutation"];
}>;

function assertCapturedVerifier({ resolvedLocator: locator, operation }: FinishContext,
  { login }: CapturedRegistration, verifier: OnboardingVerifierRow | undefined): void {
  const pepper = readPrivateFile(join(locator.stateRoot, "machine", "profile-pepper"), { label: "lock", maxBytes: 32 });
  if (pepper === undefined || verifier === undefined || verifier.emailKey !== operation.emailKey
    || emailKey(pepper.bytes, login.email) !== operation.emailKey
    || (login.kind === "relay" ? !matchesOnboardingRelay(login, verifier) : !passwordMatches(login.password, verifier))) {
    fail("profile-onboarding-finish-verifier-changed");
  }
}

function assertPublishedRegistration(row: ProfileRegistryRow, operation: SignUpOperation, revision: number): void {
  if (row.registration.operationId !== operation.operationId || row.registration.commandId !== operation.commandId
    || row.registration.writeId !== operation.writeId || row.registration.credentialRevision !== revision
    || operation.relay !== undefined && row.relayEmail !== operation.relay.email
    || canonicalJsonStringify(row.registration.onboardingCompletion) !== canonicalJsonStringify(profileOnboardingCompletion(operation))) fail("profile-signup-intent-mismatch");
}

function prepareRegistrationIntent({ control, resolvedLocator: locator, operation }: FinishContext,
  before: ProfileRegistryDocument, captured: CapturedRegistration) {
  const root = join(locator.stateRoot, "profiles", operation.profileId);
  assertCanonicalProfileBinding(join(root, "state.db"), { installationId: locator.installationId, profileId: operation.profileId });
  const verifierOwner = createProfileVerifiers(locator.stateRoot), { login } = captured;
  const prepared = login.kind === "relay"
    ? verifierOwner.prepareFromRow(operation.profileId, { emailKey: operation.emailKey, salt: login.salt, passwordVerifier: login.passwordVerifier })
    : verifierOwner.prepare(operation.profileId, login.email, login.password);
  const verifier = verifyPreparedProfileVerifier(prepared, locator.stateRoot, operation.profileId, operation.emailKey);
  const verifierPath = join(locator.stateRoot, "machine", "profile-verifiers.json"), priorVerifiers = readStrict(verifierPath, ProfileVerifierDocumentSchema);
  if (priorVerifiers.profiles.some(row => row.profileId === operation.profileId || row.emailKey === operation.emailKey)) fail("profile-onboarding-verifier-binding-invalid");
  const row = ProfileRegistryRowSchema.parse({ profileId: operation.profileId, ...deriveProfileNames(operation.firstName, operation.lastName),
    registration: { operationId: operation.operationId, commandId: operation.commandId, writeId: operation.writeId,
      credentialRevision: captured.revision, onboardingCompletion: profileOnboardingCompletion(operation) },
    ...(operation.relay === undefined ? {} : { relayEmail: operation.relay.email }),
    createdAt: operation.createdAt, lastSignedInAt: operation.createdAt, credentialState: "saved", duoState: "ready", lifecycle: "ready" }),
    next = advanceProfileRegistryDocument(before, { profiles: [...before.profiles, row] }),
    prior = readStrict(join(control, "profile-registry.json"), ProfileContinuitySchema);
  const intent = ProfilePublicationSchema.parse({ kind: "onboarding-finish", schemaVersion: 1, installationId: locator.installationId,
    prior, operation, priorDocument: before, document: next, priorVerifiers, verifiers: { ...priorVerifiers, profiles: [...priorVerifiers.profiles, verifier] },
    credentials: captured.credentials, pepper: preparedProfileVerifierPepperWitness(prepared, locator.stateRoot, operation.profileId, operation.emailKey), databases: profileAuthorityFileWitnesses(root) });
  if (intent.kind !== "onboarding-finish") fail("profile-onboarding-finish-invalid");
  return { intent, prepared, verifier };
}

function publishRegistration(context: FinishContext, before: ProfileRegistryDocument,
  inspect: () => CapturedRegistration, assertCurrent: () => void): void {
  const { control, resolvedLocator: locator, intentPath, operation } = context, captured = inspect();
  if (lstatMaybe(intentPath)) {
    const pending = readStrict(intentPath, ProfilePublicationSchema);
    if (pending.kind !== "onboarding-finish" || canonicalJsonStringify(pending.operation) !== canonicalJsonStringify(operation)) fail("profile-onboarding-finish-pending");
    const revalidate = () => {
      const next = inspect();
      if (next.revision !== captured.revision || canonicalJsonStringify(next.credentials) !== canonicalJsonStringify(pending.credentials)) fail("profile-onboarding-finish-source-changed");
      assertCapturedVerifier(context, next, pending.verifiers.profiles.find(row => row.profileId === operation.profileId));
    };
    revalidate(); prepareProfileOnboardingFinish(control, locator, pending, revalidate)(); return;
  }
  const row = before.profiles.find(row => row.profileId === operation.profileId);
  if (row !== undefined) {
    assertPublishedRegistration(row, operation, captured.revision);
    return;
  }
  const { intent, prepared, verifier } = prepareRegistrationIntent(context, before, captured);
  const revalidate = () => {
    const next = inspect();
    if (next.revision !== captured.revision || canonicalJsonStringify(next.credentials) !== canonicalJsonStringify(captured.credentials)) fail("profile-onboarding-finish-source-changed");
    assertCapturedVerifier(context, next, verifier);
  };
  revalidate(); verifyPreparedProfileVerifier(prepared, locator.stateRoot, operation.profileId, operation.emailKey);
  assertCurrent(); atomicJson(intentPath, intent);
  prepareProfileOnboardingFinish(control, locator, intent, revalidate)();
}

function finishOnboarding(ports: FinishPorts, operation: SignUpOperation, inspectRegistration: RegistrationInspection): void {
  ports.withRegistryMutation(({ document, held, assertCurrent }) => {
    const { control, resolvedLocator, assertCurrentLocator } = ports, intentPath = join(control, "profile-publication.json");
    const scope = ports.openProfilePublicationRead({ control, resolvedLocator, operationId: operation.operationId,
      held, assertLease: assertCurrent, assertCurrentLocator });
    try {
      const inspect = () => { assertCurrent(); return inspectRegistration(scope); };
      publishRegistration({ control, resolvedLocator, intentPath, operation }, document, inspect, assertCurrent);
    } finally { scope.expire(); }
  });
}

export function createProfileOnboardingFinish(ports: FinishPorts) {
  return (operation: SignUpOperation, inspectRegistration: RegistrationInspection) => finishOnboarding(ports, operation, inspectRegistration);
}
