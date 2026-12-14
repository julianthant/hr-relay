import type { ProfileDatabaseBinding, SignUpOperation } from "../../../models/profiles/profile.js";
import { join } from "node:path";
import { z } from "zod";
import { DuoCredentialRecordSchema } from "../../../models/config/duo-credential-store.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import type { ProfilePublicationRead } from "../admission/installation.js";
import type { OfflineMaintenanceOperation } from "../admission/lifetime-lock.js";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners } from "../source-closure.js";
import { sameDirectory, fileIdentityObservation, noSymlinkAncestry, readPrivateFile, type DirectoryIdentity } from "./credential-safe-file.js";
import type { CanonicalCredentialPublicationSource } from "./canonical-credential-store.js";
import { Digest, CanonicalCredentialPublicationSourceSchema, Binding, Counter, type Head, maxBytes } from "./canonical-credential-format.js";
import { digest, parse, authenticateHead, open } from "./canonical-credential-crypto.js";
import { kinds, activeHeadOf, canonicalPaths, fixedCanonicalPaths } from "./canonical-credential-paths.js";
import { inspectCanonicalNamespace } from "./canonical-credential-namespace.js";
import { type CanonicalCredentialKind, type CanonicalCredentialRecord, CanonicalCredentialError, CredentialMaintenanceHold } from "./canonical-credential-errors.js";

export function captureCanonicalCredentialPublication(machine: RuntimeAdmission, profile: RuntimeAdmission,
  operation: SignUpOperation, publication: ProfilePublicationRead) {
  requireRuntimeAdmission(machine); requireRuntimeAdmission(profile, publication);
  const assertCurrent = () => machine.profiles.assertCanonicalCredentialCreation(profile, operation, publication);
  return captureCredentialPublication(machine, profile, assertCurrent);
}

export function captureStoppedStartupCredentialPublication(machine: RuntimeAdmission, operation: SignUpOperation) {
  return captureCredentialPublication(machine, machine, () => machine.profiles.assertStoppedStartupRegistrationInspection(operation));
}

function captureCredentialPublication(machine: RuntimeAdmission, profile: RuntimeAdmission,
  assertCurrent: () => Readonly<{ machineRoot: string; profileRoot: string; binding: ProfileDatabaseBinding; operation: SignUpOperation }>) {
  const source = assertCurrent(), operation = source.operation, ancestry = new Map<string, DirectoryIdentity>();
  const paths = fixedCanonicalPaths(source.machineRoot, source.profileRoot, source.binding);
  try {
    assertCurrent();
    if (!noSymlinkAncestry(paths.directory, ancestry)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    const headFile = readPrivateFile(paths.headPath, { label: "lock", maxBytes });
    if (headFile === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    const head = activeHeadOf(parse(headFile.bytes), "unread");
    if (head.profileId !== source.binding.profileId || head.installationId !== source.binding.installationId
      || head.key.keyId !== operation.credentials.keyId || head.generation !== operation.credentials.generation) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    assertCurrent(); const key = authenticateHead(head);
    inspectCanonicalNamespace({ paths, head, key, owned: new Map(), assertCurrent, ancestry });
    const records: Partial<Record<CanonicalCredentialKind, CanonicalCredentialRecord | undefined>> = {};
    const witness = captureRecordWitness({ paths, head, key, records, headFile, assertCurrent });
    for (const file of [{ path: paths.headPath, ...witness.head }, ...witness.files.map(file => ({ path: paths.records[file.kind], ...file }))]) {
      assertCurrent(); const current = readPrivateFile(file.path, { label: "protected.json", maxBytes });
      if (current === undefined || !sameDirectory(current.identity, file) || digest(current.bytes) !== file.digest) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    }
    assertCurrent(); return deepFreeze({ source: witness, records, head });
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) {
      machine.retainSourceClosure(error); profile.retainSourceClosure(error);
      retainUnprovedSourceOwners(error, { admission: { machine, profile } });
    }
    throw error;
  }
}

function captureRecordWitness({ paths, head, key, records, headFile, assertCurrent }: {
  paths: ReturnType<typeof fixedCanonicalPaths>; head: Head; key: Buffer;
  records: Partial<Record<CanonicalCredentialKind, CanonicalCredentialRecord | undefined>>;
  headFile: NonNullable<ReturnType<typeof readPrivateFile>>; assertCurrent: () => void;
}): CanonicalCredentialPublicationSource {
  const files = [];
  for (const kind of kinds) {
    assertCurrent(); const file = readPrivateFile(paths.records[kind], { label: "protected.json", maxBytes });
    if (file === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    records[kind] = open(head, key, kind, file.bytes);
    files.push({ kind, ...fileIdentityObservation(file.identity, { preserveSafeNumbers: true }), digest: digest(file.bytes) });
  }
  return CanonicalCredentialPublicationSourceSchema.parse({ head: { ...fileIdentityObservation(headFile.identity, { preserveSafeNumbers: true }), digest: digest(headFile.bytes) }, files });
}

export const CanonicalCredentialRestoreSnapshotSchema = z.strictObject({ binding: Binding,
  generation: z.number().int().safe().positive(), keyId: z.uuid(), digest: Digest,
  counters: z.array(Counter).max(1000), retired: z.array(z.string().min(1)).max(100_000) });

export function captureStoppedCanonicalCredentialHead(admission: RuntimeAdmission, operation: OfflineMaintenanceOperation) {
  requireRuntimeAdmission(admission).stopped.assertStoppedProfile(operation);
  const paths = canonicalPaths(admission), ancestry = new Map<string, DirectoryIdentity>();
  const assertCurrent = () => admission.stopped.assertStoppedProfile(operation);
  try {
    assertCurrent();
    if (!noSymlinkAncestry(paths.directory, ancestry)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    if (readPrivateFile(paths.operationPath, { label: "lock", maxBytes: 100 * 1024 * 1024 }) !== undefined) throw new CredentialMaintenanceHold("CREDENTIAL_OPERATION_PENDING");
    const file = readPrivateFile(paths.headPath, { label: "lock", maxBytes });
    if (file === undefined) throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_REQUIRED");
    const head = activeHeadOf(parse(file.bytes), "absent");
    if (head.installationId !== paths.binding.installationId || head.profileId !== paths.binding.profileId) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    assertCurrent();
    const key = authenticateHead(head);
    inspectCanonicalNamespace({ paths, head, key, owned: new Map(), assertCurrent, ancestry });
    assertCurrent();
    for (const kind of kinds) {
      const record = readPrivateFile(paths.records[kind], { label: "protected.json", maxBytes });
      if (record === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
      open(head, key, kind, record.bytes); assertCurrent();
    }
    const after = readPrivateFile(paths.headPath, { label: "lock", maxBytes });
    if (after === undefined || !after.bytes.equals(file.bytes) || !sameDirectory(after.identity, file.identity)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    return deepFreeze(CanonicalCredentialRestoreSnapshotSchema.parse({ binding: paths.binding, generation: head.generation, keyId: head.key.keyId,
      digest: digest(file.bytes), counters: head.counters, retired: head.retired }));
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) { admission.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission, restore: operation }); }
    throw error;
  }
}

export function captureStoppedIncompleteCredentials(admissionInput: RuntimeAdmission) {
  const admission = requireRuntimeAdmission(admissionInput), paths = canonicalPaths(admission);
  const current = () => admission.stopped.assertStoppedIncompleteProfileInventory();
  try {
    current();
    if (readPrivateFile(paths.operationPath, { label: "lock", maxBytes: 100 * 1024 * 1024 }) !== undefined) throw new CredentialMaintenanceHold("CREDENTIAL_OPERATION_PENDING");
    const source = readPrivateFile(paths.headPath, { label: "lock", maxBytes });
    if (source === undefined) throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_REQUIRED");
    const head = activeHeadOf(parse(source.bytes), "absent");
    if (head.installationId !== paths.binding.installationId || head.profileId !== paths.binding.profileId
      || head.counters.length !== 0 || head.retired.length !== 0) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    const key = authenticateHead(head);
    inspectCanonicalNamespace({ paths, head, key, owned: new Map(), assertCurrent: current });
    const files = incompleteFiles(paths, head, key, current);
    const protectedRecord = incompleteProtectedRecord(files);
    current();
    return { record: protectedRecord, keyId: head.key.keyId, generation: head.generation,
      credentials: CanonicalCredentialPublicationSourceSchema.parse({ head: { ...fileIdentityObservation(source.identity, { preserveSafeNumbers: true }), digest: digest(source.bytes) },
        files: files.map(({ kind, file }) => ({ kind, ...fileIdentityObservation(file.identity, { preserveSafeNumbers: true }), digest: digest(file.bytes) })) }) };
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) { admission.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission }); }
    throw error;
  }
}

function incompleteFiles(paths: ReturnType<typeof canonicalPaths>, head: Head, key: Buffer, current: () => void) {
  return kinds.map(kind => {
    current();
    const file = readPrivateFile(paths.records[kind], { label: "protected.json", maxBytes });
    if (file === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    return { kind, file, record: open(head, key, kind, file.bytes) };
  });
}

function incompleteProtectedRecord(files: ReturnType<typeof incompleteFiles>) {
  const duo = files.find(file => file.kind === "duo")?.record;
  if (duo !== undefined && DuoCredentialRecordSchema.parse(duo.value).credentials.length !== 0
    || files.find(file => file.kind === "chatgpt")?.record !== undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  const protectedRecord = files.find(file => file.kind === "protected")?.record;
  if (protectedRecord === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  return protectedRecord;
}

export function readStoppedProtectedRecord(admissionInput: RuntimeAdmission, purpose: "logout" | "layout" | "startup-recovery"): CanonicalCredentialRecord {
  const admission = requireRuntimeAdmission(admissionInput), path = join(admission.stateRoot, "state.db");
  const current = () => {
    if (purpose === "layout") admission.stopped.assertFixedLayoutDatabase(path);
    else if (purpose === "startup-recovery") admission.profiles.assertStoppedStartupRecoveryDatabase(path);
    else admission.logout.assertPendingLogoutSettlementDatabase(path);
  };
  current();
  const paths = canonicalPaths(admission);
  try {
    if (readPrivateFile(paths.operationPath, { label: "lock", maxBytes: 100 * 1024 * 1024 }) !== undefined) throw new CredentialMaintenanceHold("CREDENTIAL_OPERATION_PENDING");
    const source = readPrivateFile(paths.headPath, { label: "lock", maxBytes });
    if (source === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    const head = activeHeadOf(parse(source.bytes), "absent");
    if (head.installationId !== paths.binding.installationId || head.profileId !== paths.binding.profileId) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    const key = authenticateHead(head);
    inspectCanonicalNamespace({ paths, head, key, owned: new Map(), assertCurrent: current });
    current();
    const file = readPrivateFile(paths.records.protected, { label: "protected.json", maxBytes });
    if (file === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    const record = open(head, key, "protected", file.bytes);
    const after = readPrivateFile(paths.headPath, { label: "lock", maxBytes });
    if (record === undefined || after === undefined || !after.bytes.equals(source.bytes)
      || !sameDirectory(after.identity, source.identity)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    current(); return record;
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) { admission.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission }); }
    throw error;
  }
}
