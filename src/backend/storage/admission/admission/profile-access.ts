import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { LogoutOperationSchema, SignUpOperationSchema, type ProfileRegistryDocument, type SignUpOperation } from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { readPrivateFile } from "../../configuration/credential-safe-file.js";
import type { RuntimeAdmission } from "../admission.js";
import { readProfilePublicationRegistry, type ProfilePublicationRead } from "../installation.js";
import { recordOf } from "./admission-record.js";

type AccessPurpose = "issue" | "custody" | "runtime" | "repair";
type ProfileRow = ProfileRegistryDocument["profiles"][number];

export interface ProfileAccess {
  readonly profileId: string;
  readonly phase: "setup" | "runtime" | "settlement";
  readonly operationId?: string;
  verify(purpose: AccessPurpose, publication?: ProfilePublicationRead): void;
}

function operationIdentity(operation: SignUpOperation) {
  return { operationId: operation.operationId, profileId: operation.profileId,
    commandId: operation.commandId, writeId: operation.writeId, emailKey: operation.emailKey, firstName: operation.firstName ?? null,
    lastName: operation.lastName ?? null, createdAt: operation.createdAt, commandFingerprint: operation.commandFingerprint, workspace: operation.workspace ?? null,
    credentials: { operationId: operation.credentials.operationId, keyId: operation.credentials.keyId, generation: operation.credentials.generation } };
}

function registrationIdentity(row: ProfileRow | undefined) {
  return { profileId: row?.profileId, createdAt: row?.createdAt, registration: row?.registration };
}

function fingerprint(authority: unknown): string {
  return createHash("sha256").update(canonicalJsonStringify(authority)).digest("hex");
}

function readSetupOperation(path: string, operationId: string): SignUpOperation {
  const file = readPrivateFile(join(path, `${operationId}.json`), { label: "lock", maxBytes: 1_048_576 });
  if (file === undefined) throw new Error("profile-storage-claim-changed");
  return SignUpOperationSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
}

function setupIdentity(path: string, pending: SignUpOperation | undefined, input: Readonly<{
  original: ProfileRow | undefined; registered: ProfileRow | undefined; purpose: AccessPurpose; publication: ProfilePublicationRead | undefined;
}>) {
  const { original, registered, purpose, publication } = input;
  if (pending === undefined || original === undefined && registered !== undefined
    && (registered.registration.operationId !== pending.operationId || registered.registration.commandId !== pending.commandId
      || registered.registration.writeId !== pending.writeId || purpose !== "custody" && publication === undefined)) throw new Error("profile-storage-claim-changed");
  const operation = readSetupOperation(path, pending.operationId);
  if (purpose !== "custody" && (operation.onboarding?.abort !== undefined || publication === undefined && operation.phase !== "applying")) throw new Error("profile-setup-operation-not-current");
  return operationIdentity(operation);
}

function runtimeIdentity(row: ProfileRow | undefined) {
  if (row === undefined) throw new Error("profile-storage-claim-changed");
  return registrationIdentity(row);
}

function assertCurrentSession(machine: RuntimeAdmission, current: ProfileRegistryDocument, registered: ProfileRow | undefined, claim: Readonly<{
  id: string; phase: "setup" | "runtime"; purpose: AccessPurpose; generation: number;
}>): void {
  const { id, phase, purpose, generation } = claim;
  if (current.sessionGeneration !== generation) throw new Error("profile-storage-claim-generation-changed");
  if (purpose === "runtime" && phase === "runtime" && current.activeProfileId !== id) throw new Error("profile-session-not-current");
  const operations = machine.machine.readProfileOperations();
  if (operations.some(operation => operation.kind === "logout" ? operation.phase !== "complete"
    : operation.kind === "duo-reenrol" ? purpose === "repair" && operation.profileId === id && operation.commit !== undefined
    : phase === "runtime" && (purpose !== "repair" || operation.profileId === id))
    || (phase === "setup" ? current.activeProfileId !== null && current.activeProfileId !== id
      : registered?.lifecycle !== "ready" || registered.credentialState !== "saved" || (registered.registration.onboardingCompletion === undefined && !registered.registration.workspace))) {
    throw new Error("profile-storage-claim-unavailable");
  }
}

export function captureProfileAccess(machine: RuntimeAdmission, profileId: string): ProfileAccess {
  machine.assertWritable();
  if (recordOf(machine).scope !== "installation") throw new Error("profile-machine-authority-required");
  const root = machine.stateRoot;
  const id = z.uuid().parse(profileId);
  const document = machine.readProfileRegistry();
  const row = document.profiles.find(entry => entry.profileId === id);
  const path = join(root, "machine", "operations");
  const operations = machine.machine.readProfileOperations();
  const pending = operations.filter((entry): entry is SignUpOperation => entry.kind === "sign-up" && entry.profileId === id);
  if (row === undefined && pending.length !== 1) throw new Error("profile-storage-claim-unregistered");
  if (row !== undefined && row.lifecycle !== "ready") throw new Error("profile-storage-claim-unavailable");
  const phase = pending.length === 1 ? "setup" : "runtime";
  const pendingOperation = pending[0];
  if (row === undefined && pendingOperation === undefined) throw new Error("profile-storage-claim-unregistered");
  const captured = fingerprint(phase === "setup" && pendingOperation !== undefined ? operationIdentity(pendingOperation) : registrationIdentity(row));
  return { profileId: id, phase, verify: (purpose, publication) => {
    if (purpose === "repair" && phase !== "runtime") throw new Error("profile-storage-claim-unavailable");
    if (publication !== undefined) {
      if (phase !== "setup" || pendingOperation === undefined) throw new Error("profile-credential-key-stage-owner-mismatch");
      publication.assertOperation(root, pendingOperation.operationId);
    }
    const current = publication === undefined ? machine.readProfileRegistry() : readProfilePublicationRegistry(publication);
    const registered = current.profiles.find(entry => entry.profileId === id);
    const authority = phase === "setup" ? setupIdentity(path, pendingOperation, { original: row, registered, purpose, publication }) : runtimeIdentity(registered);
    if (purpose !== "custody") assertCurrentSession(machine, current, registered, { id, phase, purpose, generation: document.sessionGeneration });
    if (fingerprint(authority) !== captured) throw new Error("profile-storage-claim-changed");
  } };
}

export function captureSettlementAccess(machine: RuntimeAdmission, operationId: string): ProfileAccess {
  machine.assertWritable();
  if (recordOf(machine).scope !== "installation") throw new Error("profile-machine-authority-required");
  const id = z.uuid().parse(operationId);
  const read = () => {
    const document = machine.readProfileRegistry();
    const file = readPrivateFile(join(recordOf(machine).stateRoot, "machine", "operations", `${id}.json`), { label: "lock", maxBytes: 1_048_576 });
    if (file === undefined) throw new Error("profile-settlement-operation-unavailable");
    const operation = LogoutOperationSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
    const row = document.profiles.find(entry => entry.profileId === operation.profileId);
    if (operation.operationId !== id || operation.phase === "complete" || row?.lifecycle !== "cancelling" && !(row?.lifecycle === "ready" && operation.settlement?.phase === "done")
      || document.activeProfileId !== null || document.sessionGeneration !== operation.sessionGeneration + 1) throw new Error("profile-settlement-operation-unavailable");
    return operation;
  };
  const original = read();
  return { profileId: original.profileId, phase: "settlement", operationId: id, verify: () => {
    const current = read();
    if (current.profileId !== original.profileId || current.at !== original.at || current.sessionGeneration !== original.sessionGeneration) throw new Error("profile-settlement-operation-changed");
  } };
}
