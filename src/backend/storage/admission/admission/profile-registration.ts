import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DuoCredentialRecordSchema } from "../../../../models/config/duo-credential-store.js";
import { PROTECTED_SETTINGS_SCHEMA_HASH } from "../../../../models/config/protected-settings.js";
import { assertFinishedProfileOnboarding, ProfileOperationSchema, SignUpOperationSchema, type ProfileOperation, type SignUpOperation } from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { captureCanonicalCredentialPublication, captureStoppedStartupCredentialPublication } from "../../configuration/canonical-credential-store.js";
import { readPrivateFile } from "../../configuration/credential-safe-file.js";
import { authenticateDocument, initialDocument } from "../../configuration/credential-store.js";
import { validateDuoKeyPair } from "../../configuration/duo-signing.js";
import type { inspectProtectedSettingsSource } from "../../configuration/protected-settings-upgrade.js";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners } from "../../source-closure.js";
import { assertCanonicalProfileBinding } from "../../sqlite/profile-local-databases.js";
import { requireRuntimeAdmission } from "../admission-identity.js";
import type { RuntimeAdmission } from "../admission.js";
import type { InstallationLease, ProfilePublicationRead } from "../installation.js";
import { RuntimeLifetimeLock, type WorkerRuntimeLifetimeLock } from "../lifetime-lock.js";
import { recordOf } from "./admission-record.js";
import { assertCurrentProfileAccess } from "./liveness-scope.js";
import { assertMachineRuntime } from "./machine-lease.js";
import { completePublishedWorkspaceRegistration, hasPublishedWorkspace } from "./stopped-workspace-registration.js";

type ProtectedDocument = ReturnType<typeof inspectProtectedSettingsSource>;
type RegistrationDocument = ProtectedDocument | ReturnType<typeof authenticateDocument>;
type CapturedPublication = ReturnType<typeof captureCanonicalCredentialPublication>;

const StartupRegistrationProofSchema = z.strictObject({ operationId: z.uuid() });
export type StartupRegistrationProof = z.infer<typeof StartupRegistrationProofSchema>;
type StagedRegistration = {
  lifetime: RuntimeLifetimeLock | WorkerRuntimeLifetimeLock; installationId: string; operation: string;
  source: CapturedPublication["source"];
  document: ProtectedDocument;
};
const startupRegistrationProofs = new WeakMap<StartupRegistrationProof, StagedRegistration>();

function readOperationFile(machineRoot: string, name: string) {
  return readPrivateFile(join(machineRoot, "machine", "operations", name), { label: "lock", maxBytes: 1_048_576 });
}

function decodeOperation(bytes: Uint8Array): unknown {
  const decoded: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  return decoded;
}

function operationFileMatches<T>(file: ReturnType<typeof readOperationFile>, operation: T, schema: z.ZodType<T>): boolean {
  return file !== undefined && canonicalJsonStringify(schema.parse(decodeOperation(file.bytes))) === canonicalJsonStringify(operation);
}

export function machineOperationMatches<T extends { operationId: string }>(machineRoot: string, operation: T, schema: z.ZodType<T>): boolean {
  return operationFileMatches(readOperationFile(machineRoot, `${operation.operationId}.json`), operation, schema);
}

function readMachineOperations(self: RuntimeAdmission, missing: string): readonly ProfileOperation[] {
  const directory = join(recordOf(self).stateRoot, "machine", "operations");
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter(name => name.endsWith(".json")).map(name => {
    const file = readOperationFile(recordOf(self).stateRoot, name);
    if (file === undefined) throw new Error(missing);
    return ProfileOperationSchema.parse(decodeOperation(file.bytes));
  });
}

function publishProfileRegistration(self: RuntimeAdmission, profile: RuntimeAdmission, operation: SignUpOperation, proof?: StartupRegistrationProof): void {
  assertMachineRuntime(self);
  if (recordOf(profile).profileParent !== self) throw new Error("profile-publication-owner-required");
  try { (recordOf(self).authority as InstallationLease).publishProfileRegistration(operation, profile, proof); }
  catch (error) {
    if (hasUnprovedSourceClosure(error)) retainUnprovedSourceOwners(error, { admission: { machine: self, profile } });
    throw error;
  }
}

function stagedRegistration(machine: RuntimeAdmission, operation: SignUpOperation, captured: CapturedPublication, proof?: StartupRegistrationProof) {
  if (proof === undefined) return undefined;
  const staged = startupRegistrationProofs.get(proof);
  if (staged === undefined || staged.lifetime !== machine.lifetime || staged.installationId !== machine.locator.installationId
    || staged.operation !== canonicalJsonStringify(operation) || canonicalJsonStringify(staged.source) !== canonicalJsonStringify(captured.source)) throw new Error("profile-startup-registration-proof-changed");
  return staged;
}

function receiptRequestMatches(document: RegistrationDocument, operation: SignUpOperation, schemaHash: string): boolean {
  const latest = document.latestRequest;
  return latest?.kind === "apply" && operation.expectedRevision !== undefined
    && latest.request.commandId === operation.commandId && latest.request.writeId === operation.writeId
    && latest.request.commandFingerprint === operation.commandFingerprint && latest.request.updatedAt === operation.createdAt
    && latest.request.expectedRevision === operation.expectedRevision && latest.request.protectedSchemaHash === schemaHash
    && document.record.revision === operation.expectedRevision + 1;
}

function receiptHistoryIsFirst(document: RegistrationDocument): boolean {
  return document.history.length === 1 && document.historyBaseRevision === 1
    && document.retiredLegacy.commandIds.length === 0 && document.retiredLegacy.writeIds.length === 0 && document.retiredLegacy.valueIds.length === 0;
}

function assertRegistrationDuo(operation: SignUpOperation, captured: CapturedPublication): void {
  const draft = operation.onboarding, key = draft?.attempts.findLast(attempt => attempt.generation === draft.generation && attempt.method === "key");
  const duo = DuoCredentialRecordSchema.parse(captured.records.duo?.value), credential = duo.credentials.find(credential => credential.state === "ready" && credential.credentialId === key?.ceremony?.credentialId);
  if (credential === undefined || key?.scope === undefined || canonicalJsonStringify(credential.scope) !== canonicalJsonStringify(key.scope)
    || captured.head.retired.includes(credential.credentialId) || captured.head.counters.some(counter => counter.credentialId === credential.credentialId && counter.publicKeySpki !== credential.publicKeySpki)) throw new Error("profile-registration-duo-required");
  validateDuoKeyPair(credential.privateKeyPkcs8, credential.publicKeySpki);
}

function registrationDocument(staged: StagedRegistration | undefined, frame: NonNullable<CapturedPublication["records"]["protected"]>, operation: SignUpOperation): RegistrationDocument {
  const document = staged?.document ?? authenticateDocument(frame.value);
  const schemaHash = staged?.document.record.protectedSchemaHash ?? PROTECTED_SETTINGS_SCHEMA_HASH;
  if (document.record.revision !== frame.revision || !receiptRequestMatches(document, operation, schemaHash) || !receiptHistoryIsFirst(document)) throw new Error("profile-registration-receipt-invalid");
  return document;
}

function assertRegistrationInputs(document: RegistrationDocument) {
  const email = document.record.entries.ucpathUserId?.value, password = document.record.entries.ucpathPassword?.value;
  if (email === undefined || password === undefined) throw new Error("profile-registration-input-required");
}

type RegistrationRead = Readonly<{ operation: SignUpOperation; publication: ProfilePublicationRead; proof?: StartupRegistrationProof }>;

function assertBlankWorkspaceCredentials(operation: SignUpOperation, captured: CapturedPublication, frame: NonNullable<CapturedPublication["records"]["protected"]>): void {
  if (frame.revision !== 1 || operation.credentials.protectedRevision !== 1 || captured.records.duo !== undefined || captured.records.chatgpt !== undefined
    || canonicalJsonStringify(authenticateDocument(frame.value)) !== canonicalJsonStringify(initialDocument())) throw new Error("profile-workspace-not-empty");
}

function readProfileRegistration(self: RuntimeAdmission, lease: InstallationLease, { operation, publication, proof }: RegistrationRead) {
  requireRuntimeAdmission(self, publication);
  const machine = recordOf(self).profileParent;
  if (machine === undefined || recordOf(machine).authority !== lease || !(lease.lifetime instanceof RuntimeLifetimeLock)) throw new Error("profile-publication-owner-required");
  if (!operation.workspace) assertFinishedProfileOnboarding(operation);
  const captured = captureCanonicalCredentialPublication(machine, self, operation, publication), frame = captured.records.protected;
  if (frame === undefined) throw new Error("profile-registration-credentials-required");
  if (operation.workspace) {
    assertBlankWorkspaceCredentials(operation, captured, frame);
    assertCanonicalCredentialCreation(machine, self, operation, publication);
    return { revision: frame.revision, credentials: captured.source };
  }
  const document = registrationDocument(stagedRegistration(machine, operation, captured, proof), frame, operation);
  assertRegistrationInputs(document);
  assertRegistrationDuo(operation, captured);
  assertCanonicalCredentialCreation(machine, self, operation, publication);
  return { revision: frame.revision, credentials: captured.source };
}

function assertStoppedStartupRegistrationInspection(self: RuntimeAdmission, input: SignUpOperation) {
  self.checks.assertExclusive(); self.machine.assertOfflineMaintenance(self.machine.maintenanceOperation());
  const r = recordOf(self);
  if (r.scope !== "installation") throw new Error("profile-startup-registration-machine-required");
  const operation = SignUpOperationSchema.parse(input);
  if (operation.workspace) {
    if (!hasPublishedWorkspace(r.authority as InstallationLease, operation)) throw new Error("profile-startup-workspace-unpublished");
  } else assertFinishedProfileOnboarding(operation);
  const file = readOperationFile(r.stateRoot, `${operation.operationId}.json`);
  if (operation.phase !== "publishing" || !operationFileMatches(file, operation, SignUpOperationSchema)) throw new Error("profile-startup-registration-operation-changed");
  const binding = { installationId: self.locator.installationId, profileId: operation.profileId }, profileRoot = join(r.stateRoot, "profiles", operation.profileId);
  assertCanonicalProfileBinding(join(profileRoot, "state.db"), binding);
  return { operation, binding, machineRoot: r.stateRoot, profileRoot };
}

function readPendingLogoutProfileIds(self: RuntimeAdmission): readonly string[] {
  self.assertReadable();
  if (recordOf(self).scope !== "installation") throw new Error("profile-logout-machine-required");
  return readMachineOperations(self, "profile-logout-operation-missing")
    .flatMap(operation => operation.kind === "logout" && operation.phase !== "complete" ? [operation.profileId] : []);
}

function readDuoReenrolCommitProfileIds(self: RuntimeAdmission): readonly string[] {
  self.assertReadable();
  if (recordOf(self).scope !== "installation") throw new Error("profile-duo-reenrol-machine-required");
  return readMachineOperations(self, "profile-duo-reenrol-operation-missing")
    .flatMap(operation => operation.kind === "duo-reenrol" && operation.commit !== undefined ? [operation.profileId] : []);
}

function captureStartupRegistrationProof(self: RuntimeAdmission, operation: SignUpOperation, inspect: typeof inspectProtectedSettingsSource): StartupRegistrationProof {
  const captured = captureStoppedStartupCredentialPublication(self, operation), frame = captured.records.protected;
  if (frame === undefined) throw new Error("profile-startup-registration-credentials-missing");
  const document = inspect(frame.value);
  if (document.record.revision !== frame.revision) throw new Error("profile-startup-registration-revision-invalid");
  if (document.schemaVersion === 4 && (operation.firstName === undefined || operation.lastName === undefined
    || document.record.entries.timekeeperName?.value !== `${operation.firstName.charAt(0)}${operation.lastName.charAt(0)}`.toUpperCase())) throw new Error("profile-startup-registration-name-invalid");
  const proof = Object.freeze(StartupRegistrationProofSchema.parse({ operationId: operation.operationId }));
  startupRegistrationProofs.set(proof, { lifetime: self.lifetime, installationId: self.locator.installationId,
    operation: canonicalJsonStringify(operation), source: captured.source, document });
  return proof;
}

function recoverPublishedWorkspace(self: RuntimeAdmission, operation: SignUpOperation): void {
  const lease = recordOf(self).authority as InstallationLease;
  completePublishedWorkspaceRegistration(lease, self.machine.maintenanceOperation(), operation, () => {
    const captured = captureStoppedStartupCredentialPublication(self, operation), frame = captured.records.protected;
    if (frame === undefined) throw new Error("profile-startup-registration-credentials-missing");
    assertBlankWorkspaceCredentials(operation, captured, frame);
    if (captured.head.counters.length !== 0 || captured.head.retired.length !== 0) throw new Error("profile-workspace-not-empty");
  });
}

async function captureStartupRegistrationProofs(self: RuntimeAdmission): Promise<readonly StartupRegistrationProof[]> {
  self.checks.assertExclusive(); self.machine.assertOfflineMaintenance(self.machine.maintenanceOperation());
  if (recordOf(self).scope !== "installation") throw new Error("profile-startup-registration-machine-required");
  const directory = join(recordOf(self).stateRoot, "machine", "operations"), proofs: StartupRegistrationProof[] = [];
  if (!existsSync(directory)) return proofs;
  const { inspectProtectedSettingsSource: inspect } = await import("../../configuration/protected-settings-upgrade.js");
  for (const name of readdirSync(directory).filter(name => name.endsWith(".json"))) {
    const file = readOperationFile(recordOf(self).stateRoot, name);
    if (file === undefined) throw new Error("profile-startup-registration-operation-missing");
    const operation = ProfileOperationSchema.parse(decodeOperation(file.bytes));
    if (operation.kind !== "sign-up") continue;
    if (operation.workspace && operation.phase === "publishing") recoverPublishedWorkspace(self, operation);
    else if (operation.onboarding?.finish !== undefined) proofs.push(captureStartupRegistrationProof(self, operation, inspect));
  }
  return proofs;
}

function initializationRoots(machine: RuntimeAdmission, profile: RuntimeAdmission, profileId: string) {
  const m = recordOf(machine), p = recordOf(profile);
  if (p.released || p.profileParent !== machine || p.scope !== "profile-initialization"
    || p.profileBinding?.profileId !== profileId || p.profileBinding.installationId !== m.locator?.installationId
    || p.stateRoot !== join(m.stateRoot, "profiles", profileId)) return undefined;
  return { binding: p.profileBinding, machineRoot: m.stateRoot, profileRoot: p.stateRoot };
}

function assertCanonicalCredentialCreation(self: RuntimeAdmission, profile: RuntimeAdmission, input: SignUpOperation, publication?: ProfilePublicationRead) {
  assertMachineRuntime(self);
  const roots = initializationRoots(self, profile, input.profileId);
  if (roots === undefined) throw new Error("profile-credential-creation-owner-mismatch");
  if (publication !== undefined) publication.assertOperation(roots.machineRoot, input.operationId);
  assertCurrentProfileAccess(profile, publication);
  const operation = SignUpOperationSchema.parse(input);
  if (operation.onboarding?.abort !== undefined) throw new Error("profile-credential-creation-aborted");
  if (!machineOperationMatches(roots.machineRoot, operation, SignUpOperationSchema)) throw new Error("profile-credential-creation-changed");
  return { operation, ...roots };
}

function assertCanonicalCredentialErasure(self: RuntimeAdmission, profile: RuntimeAdmission, input: SignUpOperation) {
  assertMachineRuntime(self); profile.assertLive();
  const roots = initializationRoots(self, profile, input.profileId);
  if (roots === undefined) throw new Error("profile-credential-erasure-owner-mismatch");
  const operation = SignUpOperationSchema.parse(input), document = self.readProfileRegistry();
  if (operation.phase !== "applying" || operation.onboarding?.abort === undefined || operation.onboarding.finish !== undefined
    || document.activeProfileId !== null || document.profiles.some(row => row.profileId === operation.profileId)) throw new Error("profile-credential-erasure-operation-required");
  if (!machineOperationMatches(roots.machineRoot, operation, SignUpOperationSchema)) throw new Error("profile-credential-erasure-changed");
  return { operation, ...roots };
}

export function registrationMembers(self: RuntimeAdmission) {
  return {
    publishProfileRegistration: (profile: RuntimeAdmission, operation: SignUpOperation, proof?: StartupRegistrationProof) => publishProfileRegistration(self, profile, operation, proof),
    readProfileRegistration: (lease: InstallationLease, operation: SignUpOperation, publication: ProfilePublicationRead, proof?: StartupRegistrationProof) =>
      readProfileRegistration(self, lease, { operation, publication, proof }),
    assertStoppedStartupRegistrationInspection: (input: SignUpOperation) => assertStoppedStartupRegistrationInspection(self, input),
    readPendingLogoutProfileIds: () => readPendingLogoutProfileIds(self),
    readDuoReenrolCommitProfileIds: () => readDuoReenrolCommitProfileIds(self),
    captureStartupRegistrationProofs: () => captureStartupRegistrationProofs(self),
    assertCanonicalCredentialCreation: (profile: RuntimeAdmission, input: SignUpOperation, publication?: ProfilePublicationRead) => assertCanonicalCredentialCreation(self, profile, input, publication),
    assertCanonicalCredentialErasure: (profile: RuntimeAdmission, input: SignUpOperation) => assertCanonicalCredentialErasure(self, profile, input),
  };
}
