import { createHash, createHmac } from "node:crypto";
import { readdirSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { FileIdentitySchema } from "../../../../models/storage/file-identity.js";
import {
  assertFinishedProfileOnboarding, ProfileOnboardingCompletionSchema, ProfileOperationSchema, ProfileRegistryDocumentSchema, SignUpOperationSchema, type ProfileRegistryDocument,
} from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { BrowserRootsSchema, parseStoppedBrowserRootUpgradeSource } from "../../browser-root-contract.js";
import { CanonicalCredentialPublicationSourceSchema, CredentialMaintenanceHold } from "../../configuration/canonical-credential-store.js";
import { readPrivateFile } from "../../configuration/credential-safe-file.js";
import { assertNoSymlinkComponents, lstatMaybe } from "../process-root.js";
import { atomicJson, controlUpgradeFile, DigestSchema, fail, privateDirectory, privateFile, readProfileEvidence, readStrict } from "./control-files.js";
import type { InstallationLocator } from "./locator-records.js";
import {
  ProfileContinuitySchema,
  StoppedRegistryV5Schema,
  StoppedOperationV5Schema,
  ProfileVerifierDocumentSchema,
  type StoppedProfileRegistryDocumentV3,
  type StoppedProfileRegistryDocumentV4
} from "./profile-control-formats.js";
import { SqliteCompanionSuffixSchema } from "../../../../models/storage/storage-status.js";

import { fsyncPath, replacePrivateFile, writePrivateStage } from "../../private-path.js";
import { assertLoginMembership, registryWithoutLogin } from "../../stopped-login-formats.js";
export { assertLoginMembership, registryWithoutLogin };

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
  const row = document.profiles.find(row => row.profileId === operation.profileId);
  if (!row || operation.phase !== "publishing" || operation.credentials.phase !== "ready" || operation.expectedRevision === undefined
    || row.registration.operationId !== operation.operationId || row.registration.commandId !== operation.commandId
    || row.registration.writeId !== operation.writeId || row.registration.credentialRevision !== operation.expectedRevision + 1
    || !same(row.registration.onboardingCompletion ?? null, profileOnboardingCompletion(operation))) fail("profile-login-upgrade-registration-proof-required");
}

const verifierChange = { priorVerifiers: ProfileVerifierDocumentSchema, verifiers: ProfileVerifierDocumentSchema };
const priorWrite = StoppedOperationV5Schema.refine(entry => entry.kind !== "sign-up" || !entry.workspace);
const priorPublication = { schemaVersion: z.literal(1), installationId: z.uuid(), prior: ProfileContinuitySchema };
export const StoppedPublicationSchema = z.lazy(() => z.discriminatedUnion("kind", [
  z.strictObject({ ...priorPublication, kind: z.literal("profile"), document: StoppedRegistryV5Schema,
    operation: z.union([z.strictObject({ kind: z.literal("write"), operation: priorWrite }), ProfileOperationMutationSchema.options[1]]).optional() }),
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

export function stoppedPublicationSource(control: string, locator: InstallationLocator) {
  return publicationSource(control, locator, 10, StoppedRegistryV5Schema);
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

export function assertProfileOperationFormats(machine: string): void {
  const operationDirectory = join(machine, "operations");
  if (lstatMaybe(operationDirectory) !== undefined) {
    assertNoSymlinkComponents(operationDirectory); privateDirectory(operationDirectory);
    for (const name of readdirSync(operationDirectory)) {
      if (!/^[0-9a-f-]{36}\.json$/u.test(name)) fail("profile-operation-identity-mismatch");
      const file = readPrivateFile(join(operationDirectory, name), { label: "lock", maxBytes: 1_048_576 });
      if (file === undefined) fail("profile-operation-identity-mismatch");
      const version = z.looseObject({ schemaVersion: z.number().int(), kind: z.string(), phase: z.string().optional() })
        .refine(value => value.kind === "duo-reenrol" || value.phase !== undefined, "profile-operation-phase-required").parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
      if (version.kind === "logout" && version.schemaVersion !== 3) throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_UNSUPPORTED", {
        cause: new Error(version.phase === "complete" ? "profile-control-upgrade-legacy-logout-completion-unproved" : "profile-control-upgrade-legacy-logout-epoch-unproved") });
    }
  }
}

export function assertBrowserFormats({ control, machine, resolvedLocator: locator }: Readonly<{ control: string; machine: string; resolvedLocator: InstallationLocator }>,
  stoppedForward: boolean, restoreOperationId?: string): void {
  if (!stoppedForward && lstatMaybe(join(control, "browser-root-upgrade.json"))) fail("browser-root-upgrade-pending");
  const browsers = stoppedForward || restoreOperationId !== undefined ? parseStoppedBrowserRootUpgradeSource(readProfileEvidence(join(machine, "browser-roots.json"), z.unknown()))
    : readProfileEvidence(join(machine, "browser-roots.json"), BrowserRootsSchema);
  if (browsers.installationId !== locator.installationId) fail("browser-registry-installation-mismatch");
}

const BackupSchema = z.strictObject({
  schemaVersion: z.literal(1), document: StoppedRegistryV5Schema, witness: ProfileContinuitySchema,
  operations: z.array(StoppedOperationV5Schema), verifiers: ProfileVerifierDocumentSchema,
  verifierFile: CanonicalCredentialPublicationSourceSchema.shape.head, sealFile: CanonicalCredentialPublicationSourceSchema.shape.head,
});
const IntentSchema = z.strictObject({ backup: BackupSchema, mac: DigestSchema });
type Backup = z.infer<typeof BackupSchema>;
const digest = (value: unknown) => createHash("sha256").update(canonicalJsonStringify(value)).digest("hex");
const same = (left: unknown, right: unknown) => canonicalJsonStringify(left) === canonicalJsonStringify(right);

function converted(backup: Backup, installationId: string) {
  const { document, witness, operations, verifiers } = backup;
  const inventory = (rows: readonly { operationId: string }[]) => rows.map(row => ({ operationId: row.operationId, digest: digest(row) }));
  if (document.installationId !== installationId || witness.installationId !== installationId || witness.digest !== digest(document)
    || witness.revision !== document.revision || witness.generation !== document.sessionGeneration || !same(witness.operations, inventory(operations))) {
    fail("profile-registry-continuity-mismatch");
  }
  const next = assertLoginMembership(document, verifiers);
  const updated = operations.map(operation => convertOperation(document, operation));
  return { document: next, operations: updated, witness: { ...witness, digest: digest(next), operations: inventory(updated) } };
}

function convertOperation(document: Backup["document"], operation: Backup["operations"][number]) {
  if (operation.kind !== "sign-up") return operation;
  assertConvertibleSetup(document, operation);
  const { emailKey: _key, relay: _relay, ...setup } = operation;
  return ProfileOperationSchema.parse(setup);
}

function files(control: string, root: string) {
  const machine = join(root, "machine");
  privateDirectory(machine);
  return { root, control, machine, stage: join(control, ".login-removal.stage"), registry: join(machine, "profiles.json"), witness: join(control, "profile-registry.json"),
    marker: join(machine, "profile-registry-version.json"), verifier: join(machine, "profile-verifiers.json"),
    pepper: join(machine, "profile-pepper"), seal: join(machine, "authority-seal-key"), intent: join(control, "login-removal.json") };
}
type Files = ReturnType<typeof files>;

function key(path: string) {
  const file = readPrivateFile(path, { label: "lock", maxBytes: 32 });
  if (file?.bytes.length !== 32) fail("profile-authority-seal-key-invalid");
  return file.bytes;
}

function publishBackup(paths: Files, intent: z.infer<typeof IntentSchema>) {
  privateDirectory(paths.control);
  const bytes = Buffer.from(canonicalJsonStringify(intent));
  if (!lstatMaybe(paths.stage)) writePrivateStage(paths.stage, bytes);
  const staged = readPrivateFile(paths.stage, { label: "lock", maxBytes: bytes.length });
  if (!staged?.bytes.equals(bytes) || lstatMaybe(paths.intent)) fail("profile-login-upgrade-backup-changed");
  fsyncPath(paths.stage);
  replacePrivateFile(paths.stage, paths.intent);
  fsyncPath(paths.control);
}

function verifiedBackup(paths: Files, installationId: string) {
  const moved = !!lstatMaybe(paths.seal);
  if (moved === !!lstatMaybe(paths.pepper)) fail("profile-login-upgrade-key-ambiguous");
  const seal = moved ? paths.seal : paths.pepper;
  const mac = (backup: Backup) => createHmac("sha256", key(seal)).update("relay:login-removal:v1\0").update(canonicalJsonStringify(backup)).digest("hex");
  if (!lstatMaybe(paths.intent)) {
    if (moved) fail("profile-login-upgrade-source-changed");
    const backup = BackupSchema.parse({ schemaVersion: 1, document: readStrict(paths.registry, StoppedRegistryV5Schema),
      witness: readStrict(paths.witness, ProfileContinuitySchema), operations: readProfileOperations(paths.root, StoppedOperationV5Schema),
      verifiers: readStrict(paths.verifier, ProfileVerifierDocumentSchema), verifierFile: controlUpgradeFile(paths.verifier), sealFile: controlUpgradeFile(seal) });
    converted(backup, installationId);
    publishBackup(paths, { backup, mac: mac(backup) });
  }
  let intent: z.infer<typeof IntentSchema>;
  try { intent = readStrict(paths.intent, IntentSchema); }
  catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) fail("profile-login-upgrade-backup-changed");
    throw error;
  }
  if (mac(intent.backup) !== intent.mac || !same(controlUpgradeFile(seal), intent.backup.sealFile)) fail("profile-login-upgrade-backup-changed");
  return intent.backup;
}

function publication(paths: Files, before: Backup, after: ReturnType<typeof converted>) {
  const pending: (() => void)[] = [];
  function step(done: boolean, publish: () => void) {
    if (!done) pending.push(publish);
    else if (pending.length) fail("profile-login-upgrade-prefix-invalid");
  }
  function replace(path: string, value: unknown, prior: unknown, next: unknown) {
    if (!same(value, prior) && !same(value, next)) fail("profile-login-upgrade-source-changed");
    if (!same(prior, next)) step(same(value, next), () => atomicJson(path, next));
  }
  const operations = readProfileOperations(paths.root, z.union([StoppedOperationV5Schema, ProfileOperationSchema]));
  if (operations.length !== before.operations.length) fail("profile-login-upgrade-operation-membership");
  operations.forEach((row, index) => replace(join(paths.machine, "operations", `${row.operationId}.json`), row, before.operations[index], after.operations[index]));
  replace(paths.registry, readStrict(paths.registry, z.union([StoppedRegistryV5Schema, ProfileRegistryDocumentSchema])), before.document, after.document);
  replace(paths.witness, readStrict(paths.witness, ProfileContinuitySchema), before.witness, after.witness);
  step(!!lstatMaybe(paths.seal), () => {
    renameSync(paths.pepper, paths.seal);
    fsyncPath(paths.machine);
  });
  const present = !!lstatMaybe(paths.verifier);
  if (present && (!same(controlUpgradeFile(paths.verifier), before.verifierFile)
    || !same(readStrict(paths.verifier, ProfileVerifierDocumentSchema), before.verifiers))) fail("profile-login-upgrade-verifier-changed");
  step(!present, () => {
    unlinkSync(paths.verifier);
    fsyncPath(paths.machine);
  });
  replace(paths.marker, readStrict(paths.marker, z.unknown()), { schemaVersion: 10 }, { schemaVersion: 11 });
  return pending;
}

export function publishStoppedLogin(control: string, locator: InstallationLocator, assertStopped: () => void): void {
  const paths = files(control, locator.stateRoot);
  const marker = readStrict(paths.marker, z.strictObject({ schemaVersion: z.number().int() }));
  if (lstatMaybe(paths.stage) && (marker.schemaVersion !== 10 || lstatMaybe(paths.intent))) fail("profile-login-upgrade-backup-changed");
  if (!lstatMaybe(paths.intent) && marker.schemaVersion !== 10) {
    if (marker.schemaVersion === 11) {
      if (lstatMaybe(paths.verifier) || lstatMaybe(paths.pepper)) fail("profile-login-upgrade-obsolete-files");
      key(paths.seal);
    }
    return;
  }
  assertStopped();
  for (const name of ["journal.json", "profile-publication.json", "profile-control-upgrade.json", "account-deletion.json", "device-recertification.json"]) {
    if (lstatMaybe(join(control, name))) fail("profile-login-upgrade-pending-unsupported");
  }
  const before = verifiedBackup(paths, locator.installationId), after = converted(before, locator.installationId);
  for (const publish of publication(paths, before, after)) publish();
  if (publication(paths, verifiedBackup(paths, locator.installationId), after).length
    || !same(profileRegistryWitness(locator.installationId, paths.registry, after.document), after.witness)) fail("profile-login-upgrade-readback-failed");
  unlinkSync(paths.intent);
  fsyncPath(control);
}
