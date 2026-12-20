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
import { assertSetupAvailable, prepareRegistryWrite, type createRegistryPublication } from "./registry-publication.js";

function profileOnboardingCompletion(operation: z.infer<typeof SignUpOperationSchema>) {
  assertFinishedProfileOnboarding(operation);
  const draft = operation.onboarding;
  if (draft?.finish === undefined) fail("profile-onboarding-incomplete");
  const key = draft.attempts.findLast(entry => entry.generation === draft.generation);
  if (key === undefined) fail("profile-onboarding-incomplete");
  return ProfileOnboardingCompletionSchema.parse({ generation: draft.generation, ...draft.finish,
    ...(operation.emailKey === null ? { loginFree: true } : {}),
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
  added: ProfileRegistryRow): void {
  const { prior, priorDocument, document } = intent;
  if (priorDocument.installationId !== locator.installationId || document.installationId !== locator.installationId
    || priorDocument.activeProfileId !== null || priorDocument.revision !== prior.revision || priorDocument.sessionGeneration !== prior.generation
    || createHash("sha256").update(canonicalJsonStringify(priorDocument)).digest("hex") !== prior.digest
    || canonicalJsonStringify(document) !== canonicalJsonStringify(advanceProfileRegistryDocument(priorDocument, { profiles: [...priorDocument.profiles, added] }))) fail("profile-onboarding-finish-invalid");
}

function assertWorkspaceFields(added: ProfileRegistryRow, operation: SignUpOperation): void {
  if (!added.registration.workspace || added.duoState !== "not-set-up" || added.lifecycle !== "ready" || added.credentialState !== "saved"
    || added.createdAt !== operation.createdAt || added.lastSignedInAt !== operation.createdAt || added.timekeeperName !== undefined
    || added.timekeeperInitials !== undefined || operation.credentials.protectedRevision !== 1) fail("profile-workspace-invalid");
  assertPublishedRegistration(added, operation, 1);
}

function assertOnboardingProfileFields(added: ProfileRegistryRow, operation: SignUpOperation): void {
  if (operation.workspace) return assertWorkspaceFields(added, operation);
  if (added.firstName !== operation.firstName || added.lastName !== operation.lastName || added.createdAt !== operation.createdAt
    || added.lifecycle !== "ready" || added.credentialState !== "saved" || added.duoState !== "ready"
    || added.registration.operationId !== operation.operationId || added.registration.commandId !== operation.commandId
    || added.registration.writeId !== operation.writeId || operation.expectedRevision === undefined
    || added.registration.credentialRevision !== operation.expectedRevision + 1
    || canonicalJsonStringify(added.registration.onboardingCompletion) !== canonicalJsonStringify(profileOnboardingCompletion(operation))) fail("profile-onboarding-finish-invalid");
}

function onboardedProfileEntry(locator: InstallationLocator, intent: FinishIntent) {
  const { operation, priorDocument, document } = intent;
  const added = document.profiles.filter(row => !priorDocument.profiles.some(prior => prior.profileId === row.profileId));
  if (intent.installationId !== locator.installationId || operation.phase !== "publishing" || operation.credentials.phase !== "ready"
    || added.length !== 1 || added[0]?.profileId !== operation.profileId || added[0].relayEmail !== operation.relay?.email) fail("profile-onboarding-finish-invalid");
  return added[0];
}

function assertOnboardingVerifierBinding(intent: Extract<FinishIntent, { pepper: unknown }>): void {
  const { operation, priorVerifiers, verifiers } = intent;
  const verifier = verifiers.profiles.find(row => row.profileId === operation.profileId);
  if (verifier === undefined || verifier.emailKey !== operation.emailKey
    || priorVerifiers.profiles.some(row => row.profileId === operation.profileId || row.emailKey === operation.emailKey)
    || canonicalJsonStringify(verifiers) !== canonicalJsonStringify({ ...priorVerifiers, profiles: [...priorVerifiers.profiles, verifier] })
    || operation.relay !== undefined && !matchesOnboardingRelay(operation.relay, verifier)) fail("profile-onboarding-finish-invalid");
}

export function assertOnboardingFinishPublicationDocument(locator: InstallationLocator, intent: FinishIntent): void {
  const { operation } = intent, added = onboardedProfileEntry(locator, intent);
  assertOnboardingRegistryDelta(locator, intent, added);
  assertSetupAvailable(locator.stateRoot, intent.priorDocument, operation);
  assertOnboardingProfileFields(added, operation);
  const current = readProfileEvidence(join(locator.stateRoot, "machine", "operations", `${operation.operationId}.json`), SignUpOperationSchema);
  if (canonicalJsonStringify(current) !== canonicalJsonStringify(operation)) fail("profile-onboarding-finish-operation-changed");
  if (!("pepper" in intent)) {
    if (createProfileVerifiers(locator.stateRoot).has(operation.profileId)) fail("profile-onboarding-finish-verifier-changed");
    return;
  }
  assertOnboardingVerifierBinding(intent);
  const pepper = readPrivateFile(join(locator.stateRoot, "machine", "profile-pepper"), { label: "lock", maxBytes: 32 });
  if (pepper === undefined || pepper.bytes.length !== 32 || !sameDirectory(pepper.identity, intent.pepper)
    || createHash("sha256").update(pepper.bytes).digest("hex") !== intent.pepper.digest) fail("profile-onboarding-finish-pepper-changed");
  if (operation.relay !== undefined && emailKey(pepper.bytes, operation.relay.email) !== operation.emailKey) fail("profile-onboarding-finish-verifier-changed");
}

function prepareVerifierWrite(intent: FinishIntent, path: string, after: boolean) {
  if (!("verifiers" in intent)) return undefined;
  const current = canonicalJsonStringify(readStrict(path, ProfileVerifierDocumentSchema));
  if (current === canonicalJsonStringify(intent.verifiers)) return undefined;
  if (after || current !== canonicalJsonStringify(intent.priorVerifiers)) fail("profile-onboarding-finish-order-invalid");
  return () => atomicJson(path, intent.verifiers);
}

function prepareProfileOnboardingFinish(control: string, locator: InstallationLocator,
  intent: FinishIntent, revalidate: () => void): () => void {
  assertOnboardingFinishPublicationDocument(locator, intent);
  const { operation, prior, priorDocument, document } = intent;
  const root = join(locator.stateRoot, "profiles", operation.profileId), registryPath = join(locator.stateRoot, "machine", "profiles.json"),
    verifierPath = join(locator.stateRoot, "machine", "profile-verifiers.json");
  revalidate(); assertCanonicalProfileBinding(join(root, "state.db"), { installationId: locator.installationId, profileId: operation.profileId });
  if (canonicalJsonStringify(profileAuthorityFileWitnesses(root)) !== canonicalJsonStringify(intent.databases)) fail("profile-onboarding-finish-source-changed");
  const currentDocument = readStrict(registryPath, ProfileRegistryDocumentSchema);
  const before = canonicalJsonStringify(currentDocument) === canonicalJsonStringify(priorDocument), after = canonicalJsonStringify(currentDocument) === canonicalJsonStringify(document);
  if (!before && !after) fail("profile-onboarding-finish-order-invalid");
  const verifierWrite = prepareVerifierWrite(intent, verifierPath, after);
  const continuity = readStrict(join(control, "profile-registry.json"), ProfileContinuitySchema);
  if (canonicalJsonStringify(continuity) !== canonicalJsonStringify(prior)
    && (!after || canonicalJsonStringify(continuity) !== canonicalJsonStringify(profileRegistryWitness(locator.installationId, registryPath, document)))) fail("profile-onboarding-finish-control-changed");
  return () => {
    revalidate();
    inspectStoppedStore({ control, stateRoot: locator.stateRoot, binding: { installationId: locator.installationId, profileId: operation.profileId } }, "enroll");
    revalidate();
    verifierWrite?.();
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
  if (login.kind === "none") {
    if (operation.emailKey !== null || verifier !== undefined || createProfileVerifiers(locator.stateRoot).has(operation.profileId)) fail("profile-onboarding-finish-verifier-changed");
    return;
  }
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
    || (operation.emailKey === null || operation.relay !== undefined) && row.relayEmail !== operation.relay?.email
    || (operation.workspace ? !row.registration.workspace : canonicalJsonStringify(row.registration.onboardingCompletion) !== canonicalJsonStringify(profileOnboardingCompletion(operation)))) fail("profile-signup-intent-mismatch");
}

function prepareVerifierBinding(locator: InstallationLocator, operation: SignUpOperation, login: CapturedRegistration["login"]) {
  if (login.kind === "none") return undefined;
  if (operation.emailKey === null) fail("profile-onboarding-verifier-binding-invalid");
  const verifierOwner = createProfileVerifiers(locator.stateRoot);
  const prepared = login.kind === "relay"
    ? verifierOwner.prepareFromRow(operation.profileId, { emailKey: operation.emailKey, salt: login.salt, passwordVerifier: login.passwordVerifier })
    : verifierOwner.prepare(operation.profileId, login.email, login.password);
  const verifier = verifyPreparedProfileVerifier(prepared, locator.stateRoot, operation.profileId, operation.emailKey);
  const verifierPath = join(locator.stateRoot, "machine", "profile-verifiers.json"), priorVerifiers = readStrict(verifierPath, ProfileVerifierDocumentSchema);
  if (priorVerifiers.profiles.some(row => row.profileId === operation.profileId || row.emailKey === operation.emailKey)) fail("profile-onboarding-verifier-binding-invalid");
  const pepper = preparedProfileVerifierPepperWitness(prepared, locator.stateRoot, operation.profileId, operation.emailKey);
  return { prepared, verifier, evidence: { priorVerifiers, verifiers: { ...priorVerifiers, profiles: [...priorVerifiers.profiles, verifier] }, pepper } };
}

function prepareRegistrationIntent({ control, resolvedLocator: locator, operation }: FinishContext,
  before: ProfileRegistryDocument, captured: CapturedRegistration) {
  const root = join(locator.stateRoot, "profiles", operation.profileId);
  assertCanonicalProfileBinding(join(root, "state.db"), { installationId: locator.installationId, profileId: operation.profileId });
  const binding = prepareVerifierBinding(locator, operation, captured.login);
  const names = operation.workspace ? {} : deriveProfileNames(
    ProfileRegistryRowSchema.shape.firstName.unwrap().parse(operation.firstName),
    ProfileRegistryRowSchema.shape.lastName.unwrap().parse(operation.lastName));
  const row = ProfileRegistryRowSchema.parse({ profileId: operation.profileId, ...names,
    registration: { operationId: operation.operationId, commandId: operation.commandId, writeId: operation.writeId,
      credentialRevision: captured.revision, ...(operation.workspace ? { workspace: true } : { onboardingCompletion: profileOnboardingCompletion(operation) }) },
    ...(operation.relay === undefined ? {} : { relayEmail: operation.relay.email }),
    createdAt: operation.createdAt, lastSignedInAt: operation.createdAt, credentialState: "saved", duoState: operation.workspace ? "not-set-up" : "ready", lifecycle: "ready" }),
    next = advanceProfileRegistryDocument(before, { profiles: [...before.profiles, row] }),
    prior = readStrict(join(control, "profile-registry.json"), ProfileContinuitySchema);
  const intent = ProfilePublicationSchema.parse({ kind: "onboarding-finish", schemaVersion: 1, installationId: locator.installationId,
    prior, operation, priorDocument: before, document: next, ...binding?.evidence,
    credentials: captured.credentials, databases: profileAuthorityFileWitnesses(root) });
  if (intent.kind !== "onboarding-finish") fail("profile-onboarding-finish-invalid");
  return { intent, binding };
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
      assertCapturedVerifier(context, next, "verifiers" in pending ? pending.verifiers.profiles.find(row => row.profileId === operation.profileId) : undefined);
    };
    revalidate(); prepareProfileOnboardingFinish(control, locator, pending, revalidate)(); return;
  }
  const row = before.profiles.find(row => row.profileId === operation.profileId);
  if (row !== undefined) {
    assertPublishedRegistration(row, operation, captured.revision);
    if (operation.emailKey === null) assertCapturedVerifier(context, captured, undefined);
    return;
  }
  assertSetupAvailable(locator.stateRoot, before, operation);
  const { intent, binding } = prepareRegistrationIntent(context, before, captured);
  const revalidate = () => {
    const next = inspect();
    if (next.revision !== captured.revision || canonicalJsonStringify(next.credentials) !== canonicalJsonStringify(captured.credentials)) fail("profile-onboarding-finish-source-changed");
    assertCapturedVerifier(context, next, binding?.verifier);
  };
  revalidate();
  if (binding !== undefined) verifyPreparedProfileVerifier(binding.prepared, locator.stateRoot, operation.profileId, binding.verifier.emailKey);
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
