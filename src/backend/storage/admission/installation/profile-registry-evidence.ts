import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { FileIdentitySchema } from "../../../../models/storage/file-identity.js";
import {
  assertFinishedProfileOnboarding, ProfileOnboardingCompletionSchema, ProfileOperationSchema, ProfileRegistryDocumentSchema, SignUpOperationSchema, type ProfileRegistryDocument,
} from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { CanonicalCredentialPublicationSourceSchema } from "../../configuration/canonical-credential-store.js";
import { fileIdentityObservation, readPrivateFile } from "../../configuration/credential-safe-file.js";
import { assertNoSymlinkComponents, lstatMaybe } from "../process-root.js";
import { controlUpgradeFile, fail, privateDirectory, privateFile, readProfileEvidence } from "./control-files.js";
import type { InstallationLocator } from "./locator-records.js";
import {
  ProfileContinuitySchema,
  StoppedProfileRegistryDocumentV4Schema, StoppedProfileOperationSchema, securityKeyOnlyRegistry,
  StoppedRegistryV5Schema,
  StoppedOperationV5Schema,
  ProfileVerifierDocumentSchema,
  type StoppedProfileRegistryDocumentV3,
  type StoppedProfileRegistryDocumentV4
} from "./profile-control-formats.js";
import { SqliteCompanionSuffixSchema } from "../../../../models/storage/storage-status.js";

import { assertLoginMembership } from "../../stopped-login-formats.js";

const ProfileOperationMutationSchema = z.union([z.strictObject({ kind: z.literal("write"), operation: ProfileOperationSchema }), z.strictObject({ kind: z.literal("delete"), operationId: z.uuid() })]);

const ProfileAuthorityFilesSchema = z.array(z.strictObject({ suffix: z.enum(["", ...SqliteCompanionSuffixSchema.options, "-journal"]),
  file: CanonicalCredentialPublicationSourceSchema.shape.head.optional() }));
const DraftMembershipSchema = z.array(z.strictObject({ path: z.string(), directory: z.boolean(), ...FileIdentitySchema.shape, size: z.number(),
  mode: z.number(), modified: z.number(), changed: z.number() }));
const FinishSchema = z.strictObject({ kind: z.literal("onboarding-finish"), schemaVersion: z.literal(1), installationId: z.uuid(), prior: ProfileContinuitySchema,
  operation: SignUpOperationSchema, priorDocument: ProfileRegistryDocumentSchema, document: ProfileRegistryDocumentSchema,
  seal: CanonicalCredentialPublicationSourceSchema.shape.head, credentials: CanonicalCredentialPublicationSourceSchema, databases: ProfileAuthorityFilesSchema });
export const ProfilePublicationSchema = z.lazy(() => z.union([
  FinishSchema,
  z.strictObject({ kind: z.literal("incomplete-profile-draft"), schemaVersion: z.literal(1), installationId: z.uuid(), prior: ProfileContinuitySchema,
    capture: z.strictObject({ operation: SignUpOperationSchema, credentials: CanonicalCredentialPublicationSourceSchema,
      membership: DraftMembershipSchema, databases: ProfileAuthorityFilesSchema }),
    priorDocument: ProfileRegistryDocumentSchema, document: ProfileRegistryDocumentSchema }),
  z.strictObject({ kind: z.literal("draft-abort"), schemaVersion: z.literal(1), installationId: z.uuid(), prior: ProfileContinuitySchema,
    capture: z.strictObject({ operation: SignUpOperationSchema, head: CanonicalCredentialPublicationSourceSchema.shape.head.optional(), membership: DraftMembershipSchema, databases: ProfileAuthorityFilesSchema }) }),
  z.strictObject({ kind: z.literal("profile"), schemaVersion: z.literal(1), installationId: z.uuid(), prior: ProfileContinuitySchema,
    document: ProfileRegistryDocumentSchema, operation: ProfileOperationMutationSchema.optional() }),
]));

export function profileOnboardingCompletion(operation: z.infer<typeof SignUpOperationSchema>) {
  assertFinishedProfileOnboarding(operation);
  const draft = operation.onboarding;
  if (draft?.finish === undefined) fail("profile-onboarding-incomplete");
  const key = draft.attempts.findLast(entry => entry.generation === draft.generation);
  if (key === undefined) fail("profile-onboarding-incomplete");
  return ProfileOnboardingCompletionSchema.parse({ generation: draft.generation, ...draft.finish,
    key: { receiptDigest: createHash("sha256").update(canonicalJsonStringify(key)).digest("hex"),
      confirmation: key.operatorConfirmedAt === undefined ? key.portal?.acceptance : "operator" } });
}

const priorSetup = StoppedOperationV5Schema.options[0];
export function assertConvertibleSetup(document: z.infer<typeof StoppedRegistryV5Schema>, operation: z.infer<typeof priorSetup>) {
  if (operation.onboarding?.abort && operation.onboarding.finish) fail("profile-login-upgrade-conflicting-registration");
  if (operation.workspace) fail("profile-login-upgrade-publication-invalid");
  if (!operation.onboarding?.abort && !operation.onboarding?.finish) fail("profile-login-upgrade-unfinished-draft");
  if (!operation.onboarding?.finish) return;
  assertConvertibleRegistrationProof(document, operation);
}

function assertConvertibleRegistrationProof(document: z.infer<typeof StoppedRegistryV5Schema>, operation: z.infer<typeof priorSetup>): void {
  const row = document.profiles.find(row => row.profileId === operation.profileId);
  if (!row || operation.phase !== "publishing" || operation.credentials.phase !== "ready" || operation.expectedRevision === undefined
    || row.registration.operationId !== operation.operationId || row.registration.commandId !== operation.commandId
    || row.registration.writeId !== operation.writeId || row.registration.credentialRevision !== operation.expectedRevision + 1
    || !same(row.registration.onboardingCompletion ?? null, profileOnboardingCompletion(operation))) fail("profile-login-upgrade-registration-proof-required");
}

const verifierChange = { priorVerifiers: ProfileVerifierDocumentSchema, verifiers: ProfileVerifierDocumentSchema };
const priorWrite = StoppedOperationV5Schema.refine(entry => entry.kind !== "sign-up" || !entry.workspace);
const priorPublication = { schemaVersion: z.literal(1), installationId: z.uuid(), prior: ProfileContinuitySchema };
const StoppedRegistryPublicationSchema = z.strictObject({ ...priorPublication, kind: z.literal("profile"), document: StoppedRegistryV5Schema,
  operation: z.union([z.strictObject({ kind: z.literal("write"), operation: priorWrite }), ProfileOperationMutationSchema.options[1]]).optional() });
export const StoppedPublicationSchema = z.lazy(() => z.discriminatedUnion("kind", [
  StoppedRegistryPublicationSchema,
  z.strictObject({ ...priorPublication, kind: z.literal("onboarding-finish"), operation: priorSetup,
    priorDocument: StoppedRegistryV5Schema, document: StoppedRegistryV5Schema, ...verifierChange,
    credentials: CanonicalCredentialPublicationSourceSchema, pepper: CanonicalCredentialPublicationSourceSchema.shape.head, databases: ProfileAuthorityFilesSchema }),
  z.strictObject({ ...priorPublication, kind: z.literal("incomplete-profile-draft"),
    capture: z.strictObject({ operation: priorSetup, credentials: CanonicalCredentialPublicationSourceSchema,
      membership: DraftMembershipSchema, databases: ProfileAuthorityFilesSchema }),
    priorDocument: StoppedRegistryV5Schema, document: StoppedRegistryV5Schema, ...verifierChange }),
  z.strictObject({ ...priorPublication, kind: z.literal("draft-abort"),
    capture: z.strictObject({ operation: priorSetup, head: CanonicalCredentialPublicationSourceSchema.shape.head.optional(),
      membership: DraftMembershipSchema, databases: ProfileAuthorityFilesSchema }) }),
]));

export const LoginPublicationEvidenceSchema = z.strictObject({
  file: CanonicalCredentialPublicationSourceSchema.shape.head, intent: StoppedRegistryPublicationSchema,
});
export type LoginPublicationEvidence = z.infer<typeof LoginPublicationEvidenceSchema>;

export function readLoginPublication(path: string): LoginPublicationEvidence | undefined {
  if (!lstatMaybe(path)) return undefined;
  assertNoSymlinkComponents(path);
  const source = readPrivateFile(path, { label: "lock", maxBytes: 1_048_576 });
  if (source === undefined) fail("profile-login-upgrade-publication-changed");
  const file = { ...fileIdentityObservation(source.identity, { preserveSafeNumbers: true }),
    digest: createHash("sha256").update(source.bytes).digest("hex") };
  const parsed = StoppedPublicationSchema.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(source.bytes)));
  if (!parsed.success) fail("profile-login-upgrade-publication-invalid");
  const intent = parsed.data;
  if (intent.kind === "onboarding-finish") fail("profile-login-upgrade-registration-proof-required");
  if (intent.kind === "incomplete-profile-draft") fail("profile-login-upgrade-incomplete-personal-draft");
  if (intent.kind !== "profile") fail("profile-login-upgrade-pending-unsupported");
  assertLoginPublicationFile(path, file);
  return { file, intent };
}

export function assertLoginPublicationFile(path: string, file: LoginPublicationEvidence["file"]): void {
  if (!lstatMaybe(path) || !same(controlUpgradeFile(path), file)) fail("profile-login-upgrade-publication-changed");
}

type LoginRegistrySource = Readonly<{
  document: z.infer<typeof StoppedRegistryV5Schema>;
  witness: z.infer<typeof ProfileContinuitySchema>;
  verifiers: z.infer<typeof ProfileVerifierDocumentSchema>;
}>;

function loginPublicationDigest(value: unknown): string {
  return createHash("sha256").update(canonicalJsonStringify(value)).digest("hex");
}

function retainedLoginRegistrations(document: LoginRegistrySource["document"]) {
  const bindings = document.profiles.map(
    ({ profileId, registration, relayEmail, createdAt, credentialState, duoState, migratedFromLegacy }) =>
      ({ profileId, registration, relayEmail: relayEmail ?? null, createdAt, credentialState, duoState, migratedFromLegacy: migratedFromLegacy ?? null }),
  ).sort((left, right) => left.profileId.localeCompare(right.profileId));
  for (const field of ["operationId", "commandId", "writeId"] as const) {
    if (new Set(bindings.map(row => row.registration[field])).size !== bindings.length) fail("profile-login-upgrade-registration-alias");
  }
  return bindings;
}

function assertLoginPublicationTransition(source: LoginRegistrySource, { document: next, prior, operation }: LoginPublicationEvidence["intent"],
  operations: LoginRegistrySource["witness"]["operations"]): void {
  if (operation !== undefined) {
    if (operation.kind !== "write" || !prior.operations.some(row => row.operationId === operation.operation.operationId
        && row.digest === loginPublicationDigest(operation.operation))
      || !same(source.document, next) || !same(source.witness, prior) || !same(prior.operations, operations)) {
      fail("profile-login-upgrade-prior-operation-unproved");
    }
  } else if (next.revision !== prior.revision + 1 || next.sessionGeneration < prior.generation || !same(prior.operations, operations)) {
    fail("profile-registry-publication-conflict");
  }
}

export function registeredLoginSuccessor(source: LoginRegistrySource, { intent }: LoginPublicationEvidence,
  installationId: string, operations: LoginRegistrySource["witness"]["operations"]) {
  const { document: next, prior } = intent;
  if ([source.document, source.witness, intent, prior, next].some(entry => entry.installationId !== installationId)) {
    fail("profile-registry-publication-conflict");
  }
  assertLoginPublicationTransition(source, intent, operations);
  const published = { ...prior, revision: next.revision, generation: next.sessionGeneration, digest: loginPublicationDigest(next) };
  const registryPublished = same(source.document, next);
  if (!same(source.witness, prior) && (!registryPublished || !same(source.witness, published))) fail("profile-login-upgrade-publication-prefix-invalid");
  const original = registryPublished ? { ...next, revision: prior.revision, sessionGeneration: prior.generation } : source.document;
  if (original.revision !== prior.revision || original.sessionGeneration !== prior.generation || loginPublicationDigest(original) !== prior.digest) {
    fail("profile-login-upgrade-prior-registration-unproved");
  }
  assertLoginMembership(original, source.verifiers);
  const converted = assertLoginMembership(next, source.verifiers);
  if (!same(retainedLoginRegistrations(original), retainedLoginRegistrations(next))) fail("profile-login-upgrade-registration-proof-required");
  return { document: converted, witness: published };
}

export function readProfileOperations<T extends { operationId: string }>(machineRoot: string, schema: z.ZodType<T>): readonly T[] {
  const directory = join(machineRoot, "machine", "operations");
  if (!lstatMaybe(directory)) return [];
  privateDirectory(directory);
  return readdirSync(directory).filter(name => name.endsWith(".json")).sort().map(name => {
    const operation = readProfileEvidence(join(directory, name), schema);
    if (name !== `${operation.operationId}.json`) fail("profile-operation-identity-mismatch");
    return operation;
  });
}
export function stoppedOperations(stateRoot: string) {
  return readProfileOperations(stateRoot, StoppedOperationV5Schema);
}

export function profileOperationInventory(machineRoot: string, schema: z.ZodType<{ operationId: string }> = ProfileOperationSchema) {
  return readProfileOperations(machineRoot, schema).map(operation => ({
    operationId: operation.operationId, digest: createHash("sha256").update(canonicalJsonStringify(operation)).digest("hex"),
  }));
}

export function profileRegistryWitness(installationId: string, path: string, document: Pick<ProfileRegistryDocument, "installationId" | "revision" | "sessionGeneration"> | StoppedProfileRegistryDocumentV4 | StoppedProfileRegistryDocumentV3,
  operationSchema?: z.ZodType<{ operationId: string }>) {
  privateFile(path);
  if (document.installationId !== installationId) fail("profile-registry-installation-mismatch");
  return ProfileContinuitySchema.parse({ schemaVersion: 7, installationId, revision: document.revision,
    digest: createHash("sha256").update(canonicalJsonStringify(document)).digest("hex"),
    generation: document.sessionGeneration, operations: profileOperationInventory(dirname(dirname(path)), operationSchema) });
}

export function readProfilePublicationSource(control: string, locator: InstallationLocator) {
  return publicationSource(control, locator, 11, ProfileRegistryDocumentSchema);
}

export function stoppedPublicationSource(control: string, locator: InstallationLocator, marker: 9): z.infer<typeof StoppedRegistryV5Schema>;
export function stoppedPublicationSource(control: string, locator: InstallationLocator): ReturnType<typeof publicationSource<z.infer<typeof StoppedRegistryV5Schema>>>;
export function stoppedPublicationSource(control: string, locator: InstallationLocator, marker?: 9) {
  if (marker === 9) {
    const { path, document, witness } = publicationSource(control, locator, marker, StoppedProfileRegistryDocumentV4Schema);
    if (!same(profileRegistryWitness(locator.installationId, path, document, StoppedProfileOperationSchema), witness)) fail("profile-registry-continuity-mismatch");
    if (document.profiles.some(row => row.registration.onboardingCompletion?.touch === undefined)) fail("release-onboarding-proof-missing");
    return securityKeyOnlyRegistry(document);
  }
  return publicationSource(control, locator, 10, StoppedRegistryV5Schema);
}

export function matchesProfileRegistryContinuity(locator: InstallationLocator,
  { path, document, witness }: ReturnType<typeof readProfilePublicationSource> | ReturnType<typeof stoppedPublicationSource>): boolean {
  const operationSchema = document.schemaVersion === 5 ? StoppedOperationV5Schema : ProfileOperationSchema;
  return same(profileRegistryWitness(locator.installationId, path, document, operationSchema), witness);
}

function publicationSource<T>(control: string, locator: InstallationLocator, version: number, schema: z.ZodType<T>) {
  if (lstatMaybe(join(control, "device-recertification.json"))) fail("device-recertification-pending");
  const path = join(locator.stateRoot, "machine", "profiles.json");
  if (lstatMaybe(join(control, "profile-control-upgrade.json"))) fail("profile-control-upgrade-pending");
  assertNoSymlinkComponents(path);
  readProfileEvidence(join(locator.stateRoot, "machine", "profile-registry-version.json"), z.strictObject({ schemaVersion: z.literal(version) }));
  const document = readProfileEvidence(path, schema);
  const witnessPath = join(control, "profile-registry.json");
  const witness = readProfileEvidence(witnessPath, ProfileContinuitySchema);
  return { path, document, witnessPath, witness };
}

const same = (left: unknown, right: unknown) => canonicalJsonStringify(left) === canonicalJsonStringify(right);
