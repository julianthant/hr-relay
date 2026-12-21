import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { FileIdentitySchema } from "../../../../models/storage/file-identity.js";
import {
  ProfileOperationSchema, ProfileRegistryDocumentSchema, ProfileVerifierDocumentSchema, SignUpOperationSchema, type ProfileRegistryDocument,
} from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { BrowserRootsSchema, parseStoppedBrowserRootUpgradeSource } from "../../browser-root-contract.js";
import { CanonicalCredentialPublicationSourceSchema, CredentialMaintenanceHold } from "../../configuration/canonical-credential-store.js";
import { readPrivateFile } from "../../configuration/credential-safe-file.js";
import { assertNoSymlinkComponents, lstatMaybe } from "../process-root.js";
import { fail, privateDirectory, privateFile, readProfileEvidence } from "./control-files.js";
import type { InstallationLocator } from "./locator-records.js";
import { ProfileContinuitySchema, type StoppedProfileRegistryDocumentV3, type StoppedProfileRegistryDocumentV4 } from "./profile-control-formats.js";
import { SqliteCompanionSuffixSchema } from "../../../../models/storage/storage-status.js";

const ProfileOperationMutationSchema = z.union([z.strictObject({ kind: z.literal("write"), operation: ProfileOperationSchema }), z.strictObject({ kind: z.literal("delete"), operationId: z.uuid() })]);

const ProfileAuthorityFilesSchema = z.array(z.strictObject({ suffix: z.enum(["", ...SqliteCompanionSuffixSchema.options, "-journal"]),
  file: CanonicalCredentialPublicationSourceSchema.shape.head.optional() }));
const DraftMembershipSchema = z.array(z.strictObject({ path: z.string(), directory: z.boolean(), ...FileIdentitySchema.shape, size: z.number(),
  mode: z.number(), modified: z.number(), changed: z.number() }));
const FinishSchema = z.strictObject({ kind: z.literal("onboarding-finish"), schemaVersion: z.literal(1), installationId: z.uuid(), prior: ProfileContinuitySchema,
  operation: SignUpOperationSchema, priorDocument: ProfileRegistryDocumentSchema, document: ProfileRegistryDocumentSchema,
  credentials: CanonicalCredentialPublicationSourceSchema, databases: ProfileAuthorityFilesSchema });
export const ProfilePublicationSchema = z.lazy(() => z.union([
  FinishSchema.refine(intent => intent.operation.emailKey === null),
  FinishSchema.extend({ priorVerifiers: ProfileVerifierDocumentSchema, verifiers: ProfileVerifierDocumentSchema,
    pepper: CanonicalCredentialPublicationSourceSchema.shape.head }).refine(intent => intent.operation.emailKey !== null),
  z.strictObject({ kind: z.literal("incomplete-profile-draft"), schemaVersion: z.literal(1), installationId: z.uuid(), prior: ProfileContinuitySchema,
    capture: z.strictObject({ operation: SignUpOperationSchema, credentials: CanonicalCredentialPublicationSourceSchema,
      membership: DraftMembershipSchema, databases: ProfileAuthorityFilesSchema }),
    priorDocument: ProfileRegistryDocumentSchema, document: ProfileRegistryDocumentSchema,
    priorVerifiers: ProfileVerifierDocumentSchema, verifiers: ProfileVerifierDocumentSchema }),
  z.strictObject({ kind: z.literal("draft-abort"), schemaVersion: z.literal(1), installationId: z.uuid(), prior: ProfileContinuitySchema,
    capture: z.strictObject({ operation: SignUpOperationSchema, head: CanonicalCredentialPublicationSourceSchema.shape.head.optional(), membership: DraftMembershipSchema, databases: ProfileAuthorityFilesSchema }) }),
  z.strictObject({ kind: z.literal("profile"), schemaVersion: z.literal(1), installationId: z.uuid(), prior: ProfileContinuitySchema,
    document: ProfileRegistryDocumentSchema, operation: ProfileOperationMutationSchema.optional() }),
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
export function profileOperationInventory(machineRoot: string, schema: z.ZodType<{ operationId: string }> = ProfileOperationSchema) {
  return readProfileOperations(machineRoot, schema).map(operation => ({
    operationId: operation.operationId, digest: createHash("sha256").update(canonicalJsonStringify(operation)).digest("hex"),
  }));
}

export function profileRegistryWitness(installationId: string, path: string, document: ProfileRegistryDocument | StoppedProfileRegistryDocumentV4 | StoppedProfileRegistryDocumentV3,
  operationSchema?: z.ZodType<{ operationId: string }>) {
  privateFile(path);
  if (document.installationId !== installationId) fail("profile-registry-installation-mismatch");
  return ProfileContinuitySchema.parse({ schemaVersion: 7, installationId, revision: document.revision,
    digest: createHash("sha256").update(canonicalJsonStringify(document)).digest("hex"),
    generation: document.sessionGeneration, operations: profileOperationInventory(dirname(dirname(path)), operationSchema) });
}

export function readProfilePublicationSource(control: string, locator: InstallationLocator) {
  if (lstatMaybe(join(control, "device-recertification.json"))) fail("device-recertification-pending");
  const path = join(locator.stateRoot, "machine", "profiles.json");
  if (lstatMaybe(join(control, "profile-control-upgrade.json"))) fail("profile-control-upgrade-pending");
  assertNoSymlinkComponents(path);
  readProfileEvidence(join(locator.stateRoot, "machine", "profile-registry-version.json"), z.strictObject({ schemaVersion: z.literal(10) }));
  const document = readProfileEvidence(path, ProfileRegistryDocumentSchema);
  readProfileEvidence(join(locator.stateRoot, "machine", "profile-verifiers.json"), ProfileVerifierDocumentSchema);
  const pepperPath = join(locator.stateRoot, "machine", "profile-pepper");
  const pepper = readPrivateFile(pepperPath, { label: "lock", maxBytes: 32 });
  if (pepper === undefined || pepper.bytes.byteLength !== 32) fail("profile-verifier-evidence-invalid");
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
