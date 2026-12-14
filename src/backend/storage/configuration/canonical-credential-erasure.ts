import { dirname, join } from "node:path";
import { z } from "zod";
import { DuoCredentialRecordSchema } from "../../../models/config/duo-credential-store.js";
import type { SignUpOperation } from "../../../models/profiles/profile.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { fsyncPath, replacePrivateFile, writePrivateStage } from "../private-path.js";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners } from "../source-closure.js";
import { credentialKeyCustody } from "./credential-key-custody.js";
import { sameDirectory, fileIdentityObservation, noSymlinkAncestry, readPrivateFile, removeExactPath, withPrivateFileLock, type DirectoryIdentity } from "./credential-safe-file.js";
import { validateDuoKeyPair } from "./duo-signing.js";
import { ErasedHeadBody, ErasedHead, CanonicalCredentialHeadSchema, type Head, maxBytes } from "./canonical-credential-format.js";
import { readStoredDuoRecord, encode, digest, parse, increment, assertHeadKeyBinding, authenticateHead, open } from "./canonical-credential-crypto.js";
import { kinds, CreateOperation, ErasePlan, EraseOperation, canonicalCredentialHeadReading, canonicalPaths } from "./canonical-credential-paths.js";
import { inspectCreatePrefix, inspectErasePrefix, publishCreate } from "./canonical-credential-prefix.js";
import { inspectCanonicalNamespace } from "./canonical-credential-namespace.js";
import { CanonicalCredentialError, CredentialMaintenanceHold } from "./canonical-credential-errors.js";

type ErasureContext = {
  paths: ReturnType<typeof canonicalPaths>; input: SignUpOperation; guard: () => void;
  abort: NonNullable<NonNullable<SignUpOperation["onboarding"]>["abort"]>;
};

function verifyErasedHead(paths: ReturnType<typeof canonicalPaths>, operation: SignUpOperation) {
  const abort = operation.onboarding?.abort;
  if (abort === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  const file = readPrivateFile(paths.headPath, { label: "lock", maxBytes });
  if (file === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  const value = parse(file.bytes), stored = CanonicalCredentialHeadSchema.safeParse(value);
  const reading = canonicalCredentialHeadReading(stored.success ? stored.data : "unparseable", "unread");
  if (!("head" in reading) || reading.state !== "erased") throw ErasedHead.safeParse(value).error ?? new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  const head = reading.head;
  assertHeadKeyBinding(head);
  if (head.installationId !== paths.binding.installationId || head.profileId !== paths.binding.profileId
    || head.key.keyId !== operation.credentials.keyId || head.operationId !== abort.operationId
    || head.generation !== abort.generation) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  return file;
}

export function captureCanonicalDraftErasure(machine: RuntimeAdmission, profile: RuntimeAdmission, operation: SignUpOperation) {
  try {
    machine.profiles.assertCanonicalCredentialErasure(profile, operation);
    const paths = canonicalPaths(profile), file = verifyErasedHead(paths, operation);
    if (readPrivateFile(paths.operationPath, { label: "lock", maxBytes: 100 * 1024 * 1024 }) !== undefined
      || Object.values(paths.records).some(path => readPrivateFile(path, { label: "protected.json", maxBytes }) !== undefined)) throw new CredentialMaintenanceHold("CREDENTIAL_OPERATION_PENDING");
    machine.profiles.assertCanonicalCredentialErasure(profile, operation);
    return { ...fileIdentityObservation(file.identity, { preserveSafeNumbers: true }), digest: digest(file.bytes) };
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) {
      machine.retainSourceClosure(error); profile.retainSourceClosure(error);
      retainUnprovedSourceOwners(error, { admission: { machine, profile } });
    }
    throw error;
  }
}

function settlePendingCreation({ paths, guard, input }: ErasureContext) {
  let saved = readPrivateFile(paths.operationPath, { label: "lock", maxBytes: 100 * 1024 * 1024 });
  if (saved !== undefined) {
    const create = CreateOperation.safeParse(parse(saved.bytes));
    if (create.success) {
      const operation = create.data;
      if (operation.operationId !== input.credentials.operationId || operation.head.key.keyId !== input.credentials.keyId
        || operation.head.generation !== input.credentials.generation || operation.priorHead.state !== "absent"
        || operation.files.some(file => file.prior.state !== "absent")) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
      let key: Buffer;
      try { guard(); key = authenticateHead(operation.head); }
      catch (cause) { throw new CredentialMaintenanceHold("CREDENTIAL_CREATE_KEY_MISSING", { cause }); }
      inspectCreatePrefix(paths, operation, key, guard);
      publishCreate(paths, operation, saved, { secret: key, assertCurrent: guard });
      saved = undefined;
    }
  }
  return saved;
}

function stageErasure({ paths, input, abort, guard }: ErasureContext) {
  const file = readPrivateFile(paths.headPath, { label: "lock", maxBytes });
  if (file === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  const stored = CanonicalCredentialHeadSchema.parse(parse(file.bytes));
  if (stored.installationId !== paths.binding.installationId || stored.profileId !== paths.binding.profileId
    || stored.key.keyId !== input.credentials.keyId) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  const reading = canonicalCredentialHeadReading(stored, "absent");
  if ("inconsistent" in reading) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  if (reading.state === "erased") {
    const erased = reading.head;
    if (erased.operationId !== abort.operationId || erased.generation !== abort.generation) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    for (const path of Object.values(paths.records)) if (readPrivateFile(path, { label: "protected.json", maxBytes }) !== undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    guard();
    assertHeadKeyBinding(erased);
    credentialKeyCustody.delete(erased.key);
    return false;
  }
  if (reading.state !== "active") throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  const parsed = reading.head;
  if (parsed.generation !== input.credentials.generation || abort.generation !== increment(parsed.generation)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  guard(); const key = authenticateHead(parsed);
  inspectCanonicalNamespace({ paths, head: parsed, key, owned: new Map(), assertCurrent: guard });
  writeErasurePlan({ paths, abort, guard }, parsed, key, file);
  return true;
}

function writeErasurePlan({ paths, abort, guard }: Omit<ErasureContext, "input">, parsed: Head, key: Buffer,
  file: NonNullable<ReturnType<typeof readPrivateFile>>) {
  let duo: z.infer<typeof DuoCredentialRecordSchema> = { credentials: [] };
  const files = kinds.map(kind => {
    guard(); const source = readPrivateFile(paths.records[kind], { label: "protected.json", maxBytes });
    if (source === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    const record = open(parsed, key, kind, source.bytes);
    if (kind === "duo" && record !== undefined) {
      duo = readStoredDuoRecord(record.value).record;
      for (const credential of duo.credentials) validateDuoKeyPair(credential.privateKeyPkcs8, credential.publicKeySpki);
    }
    return { kind, digest: digest(source.bytes), ...fileIdentityObservation(source.identity, { preserveSafeNumbers: true }) };
  });
  const head = ErasedHeadBody.parse({ schemaVersion: 1, state: "erased", ...paths.binding, generation: abort.generation,
    operationId: abort.operationId, key: parsed.key, counters: parsed.counters,
    retired: [...new Set([...parsed.retired, ...parsed.counters.map(counter => counter.credentialId), ...duo.credentials.map(credential => credential.credentialId)])] });
  const plan = ErasePlan.parse({ schemaVersion: 1, kind: "erase", ...paths.binding, operationId: abort.operationId,
    priorHead: parsed, priorHeadFile: { digest: digest(file.bytes), ...fileIdentityObservation(file.identity, { preserveSafeNumbers: true }) }, head, files });
  const operation = EraseOperation.parse({ ...plan, head: { ...head, planDigest: digest(encode(plan)) } });
  guard(); writePrivateStage(paths.operationPath, encode(operation)); fsyncPath(paths.operations); guard();
}

function publishErasureHead({ paths, abort, guard, input }: ErasureContext, saved: NonNullable<ReturnType<typeof readPrivateFile>>) {
  const parsed = EraseOperation.safeParse(parse(saved.bytes));
  if (!parsed.success) throw new CredentialMaintenanceHold("CREDENTIAL_OPERATION_PENDING");
  const operation = parsed.data;
  if (operation.operationId !== abort.operationId || operation.head.operationId !== abort.operationId
    || operation.head.generation !== abort.generation || operation.priorHead.generation !== input.credentials.generation
    || operation.priorHead.key.keyId !== input.credentials.keyId) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  const { erased, headBytes } = inspectErasePrefix(paths, operation, guard);
  if (!erased) {
    guard(); authenticateHead(operation.priorHead);
    const stage = join(paths.directory, `.${paths.binding.profileId}.${operation.operationId}.erase.tmp`);
    const existing = readPrivateFile(stage, { label: "lock", maxBytes });
    if (existing === undefined) { guard(); writePrivateStage(stage, headBytes); fsyncPath(paths.directory); }
    else if (!existing.bytes.equals(headBytes)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    guard(); replacePrivateFile(stage, paths.headPath); fsyncPath(paths.directory);
  }
  guard();
  const published = readPrivateFile(paths.headPath, { label: "lock", maxBytes });
  if (published === undefined || !published.bytes.equals(headBytes)) throw new CanonicalCredentialError("CREDENTIAL_UNCERTAIN");
  guard(); assertHeadKeyBinding(operation.priorHead); credentialKeyCustody.delete(operation.priorHead.key);
  return operation;
}

function completeErasure(context: ErasureContext) {
  const { paths, guard } = context;
  guard();
  if (readPrivateFile(join(paths.directory, `.${paths.binding.profileId}.chatgpt.lock`), { label: "lock", maxBytes: 4096 }) !== undefined) throw new CanonicalCredentialError("CREDENTIAL_BUSY");
  let saved = settlePendingCreation(context);
  if (saved === undefined) {
    if (!stageErasure(context)) return;
    saved = readPrivateFile(paths.operationPath, { label: "lock", maxBytes: 100 * 1024 * 1024 });
  }
  if (saved === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNCERTAIN");
  const operation = publishErasureHead(context, saved);
  for (const kind of kinds) {
    const expected = operation.files.find(file => file.kind === kind);
    if (expected === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    guard();
    const current = readPrivateFile(paths.records[kind], { label: "protected.json", maxBytes });
    if (current !== undefined) {
      if (digest(current.bytes) !== expected.digest || !sameDirectory(current.identity, expected)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
      removeExactPath(paths.records[kind], expected, false, "credential-erase-source-changed"); fsyncPath(dirname(paths.records[kind]));
    }
  }
  guard(); removeExactPath(paths.operationPath, saved.identity, false, "credential-erase-operation-changed"); fsyncPath(paths.operations);
}

export function eraseCanonicalDraftCredentials(machine: RuntimeAdmission, profile: RuntimeAdmission, input: SignUpOperation): void {
  requireRuntimeAdmission(machine); requireRuntimeAdmission(profile);
  const assertCurrent = () => machine.profiles.assertCanonicalCredentialErasure(profile, input);
  assertCurrent();
  const paths = canonicalPaths(profile), abort = input.onboarding?.abort;
  if (abort === undefined || input.onboarding?.attempts.some(attempt => attempt.providerClosedAt === undefined)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  const ancestry = new Map<string, DirectoryIdentity>();
  const guard = () => {
    assertCurrent();
    for (const directory of [paths.directory, paths.operations, ...Object.values(paths.records).map(dirname)]) {
      if (!noSymlinkAncestry(directory, ancestry)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    }
  };
  try { withPrivateFileLock(paths.directory, `.${paths.binding.profileId}.writer.lock`, () => {
    completeErasure({ paths, abort, guard, input });
  }); } catch (error) {
    if (hasUnprovedSourceClosure(error)) {
      machine.retainSourceClosure(error); profile.retainSourceClosure(error);
      retainUnprovedSourceOwners(error, { admission: { machine, profile } });
    }
    throw error;
  }
}
