import { dirname } from "node:path";
import { z } from "zod";
import { DuoCredentialRecordSchema } from "../../../models/config/duo-credential-store.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { encodePrivate } from "../../../rules/validation/private-equal.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import type { StoppedControlProfileInventory } from "../admission/installation.js";
import { fsyncPath, writePrivateStage } from "../private-path.js";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners } from "../source-closure.js";
import { credentialKeyCustody } from "./credential-key-custody.js";
import { sameDirectory, fileIdentityObservation, ensureChildDirectory, noSymlinkAncestry, readPrivateFile, withPrivateFileLock, type DirectoryIdentity } from "./credential-safe-file.js";
import { Digest, Binding, NativeKey, ActiveHeadBody, ActiveHead, maxBytes } from "./canonical-credential-format.js";
import { encode, digest, parse, increment, assertHeadKeyBinding, headMac, authenticateHead, authenticateHeadBody, seal, open } from "./canonical-credential-crypto.js";
import { kinds, CreateOperation, activeHeadOf, fixedCanonicalPaths } from "./canonical-credential-paths.js";
import { matchesPrior, inspectCreatePrefix, publishCreate } from "./canonical-credential-prefix.js";
import { inspectCanonicalNamespace } from "./canonical-credential-namespace.js";
import { type CanonicalCredentialKind, type CanonicalCredentialRecord, CanonicalCredentialError, CredentialMaintenanceHold } from "./canonical-credential-errors.js";

export const CanonicalCredentialConversionPlanSchema = z.strictObject({ operation: CreateOperation, digest: Digest });
export type CanonicalCredentialConversionPlan = Readonly<z.infer<typeof CanonicalCredentialConversionPlanSchema>>;

function stoppedConversionKey(source: ReturnType<RuntimeAdmission["stopped"]["readStoppedControlCredentialInventorySource"]>, plan: CanonicalCredentialConversionPlan): Buffer {
  assertHeadKeyBinding(plan.operation.head);
  if (plan.operation.head.installationId !== source.binding.installationId || plan.operation.head.profileId !== source.binding.profileId) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  const paths = fixedCanonicalPaths(source.machineRoot, source.stateRoot, source.binding), current = readPrivateFile(paths.headPath, { label: "lock", maxBytes });
  if (matchesPrior(current, plan.operation.priorHead) && current !== undefined) {
    const legacy = Binding.extend({ schemaVersion: z.literal(1), keyId: z.uuid(), key: z.string().regex(/^[A-Za-z0-9+/]{43}=$/u) }).safeParse(parse(current.bytes));
    if (legacy.success) {
      if (legacy.data.installationId !== source.binding.installationId || legacy.data.profileId !== source.binding.profileId
        || legacy.data.keyId !== plan.operation.head.key.keyId) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
      const key = Buffer.from(legacy.data.key, "base64");
      if (digest(key) !== plan.operation.head.key.keyDigest) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
      return authenticateHeadBody(plan.operation.head, key);
    }
  }
  return authenticateHead(plan.operation.head);
}

export function inspectStoppedCanonicalConversionCopy(admission: RuntimeAdmission, claim: StoppedControlProfileInventory,
  plan: CanonicalCredentialConversionPlan, frame: Readonly<{ kind: CanonicalCredentialKind; bytes: Buffer }>) {
  const { kind, bytes } = frame;
  const source = admission.stopped.readStoppedControlCredentialInventorySource(claim);
  try {
    source.assertCanonicalConversion(plan.operation.operationId, plan.digest);
    if (digest(encode(plan.operation)) !== plan.digest) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    const key = stoppedConversionKey(source, plan), record = open(plan.operation.head, key, kind, bytes);
    source.assertCanonicalConversion(plan.operation.operationId, plan.digest);
    return record;
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) { admission.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission }); }
    throw error;
  }
}

export function inspectStoppedCanonicalConversion(admission: RuntimeAdmission, claim: StoppedControlProfileInventory,
  input: CanonicalCredentialConversionPlan) {
  const source = admission.stopped.readStoppedControlCredentialInventorySource(claim), plan = CanonicalCredentialConversionPlanSchema.parse(input);
  const current = () => source.assertCanonicalConversion(plan.operation.operationId, plan.digest);
  try {
    current();
    if (digest(encode(plan.operation)) !== plan.digest || plan.operation.installationId !== source.binding.installationId
      || plan.operation.profileId !== source.binding.profileId) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    const key = stoppedConversionKey(source, plan), paths = fixedCanonicalPaths(source.machineRoot, source.stateRoot, source.binding);
    inspectCreatePrefix(paths, plan.operation, key, current);
    const records = Object.fromEntries(kinds.map(kind => {
      const file = plan.operation.files.find(file => file.kind === kind);
      if (file === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
      return [kind, open(plan.operation.head, key, kind, Buffer.from(file.bytes, "base64")) ?? { revision: 0, value: null }];
    })) as Record<CanonicalCredentialKind, CanonicalCredentialRecord>;
    current(); return records;
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) { admission.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission }); }
    throw error;
  }
}

export function inspectStoppedCurrentCanonicalCredentials(admission: RuntimeAdmission, claim: StoppedControlProfileInventory) {
  const source = requireRuntimeAdmission(admission).stopped.readStoppedControlCredentialInventorySource(claim);
  if (source.credentialFormat !== "canonical") throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_UNSUPPORTED");
  const paths = fixedCanonicalPaths(source.machineRoot, source.stateRoot, source.binding), ancestry = new Map<string, DirectoryIdentity>();
  const current = () => { admission.stopped.readStoppedControlCredentialInventorySource(claim); source.revalidateSource(); };
  try {
    current();
    if (!noSymlinkAncestry(paths.directory, ancestry)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    if (readPrivateFile(paths.operationPath, { label: "lock", maxBytes: 100 * 1024 * 1024 }) !== undefined) throw new CredentialMaintenanceHold("CREDENTIAL_OPERATION_PENDING");
    const headFile = readPrivateFile(paths.headPath, { label: "lock", maxBytes });
    if (headFile === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    const head = activeHeadOf(parse(headFile.bytes), "absent");
    if (head.installationId !== paths.binding.installationId || head.profileId !== paths.binding.profileId) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    const key = authenticateHead(head), keyDocument = credentialKeyCustody.read(head.key);
    inspectCanonicalNamespace({ paths, head, key, owned: new Map(), assertCurrent: current, ancestry });
    const records = Object.fromEntries(kinds.map(kind => {
      current(); const file = readPrivateFile(paths.records[kind], { label: "protected.json", maxBytes });
      if (file === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
      return [kind, open(head, key, kind, file.bytes) ?? { revision: 0, value: null }];
    })) as Record<CanonicalCredentialKind, CanonicalCredentialRecord>;
    current();
    return { records, retired: head.retired, keyDocument, decryptProtected(bytes: Buffer) {
      current(); const result = open(head, key, "protected", bytes); current(); return result;
    } };
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) { admission.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission }); }
    throw error;
  }
}

type LegacySource = Extract<ReturnType<RuntimeAdmission["stopped"]["readStoppedControlCredentialInventorySource"]>, { credentialFormat: "legacy" }>;

function conversionSecret(source: LegacySource, old: NonNullable<ReturnType<typeof readPrivateFile>>) {
  const legacy = Binding.extend({ schemaVersion: z.literal(1), keyId: z.uuid(), key: z.string() }).safeParse(parse(old.bytes));
  const metadata = NativeKey.extend({ legacyWitness: z.literal(true).optional() }).safeParse(parse(old.bytes));
  if (!legacy.success && !metadata.success) throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_UNSUPPORTED");
  const identity = legacy.success ? legacy.data : metadata.success ? metadata.data : undefined;
  if (identity === undefined || identity.installationId !== source.binding.installationId || identity.profileId !== source.binding.profileId
    || identity.keyId !== source.key.keyId) throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_UNSUPPORTED");
  const oldKey = legacy.success ? legacy.data : metadata.success ? credentialKeyCustody.read(NativeKey.parse({ schemaVersion: 2,
    installationId: metadata.data.installationId, profileId: metadata.data.profileId, keyId: metadata.data.keyId, keyDigest: metadata.data.keyDigest })) : undefined;
  return { oldKey, metadata };
}

function readConversionKey(source: LegacySource, old: NonNullable<ReturnType<typeof readPrivateFile>>) {
  const { oldKey, metadata } = conversionSecret(source, old);
  if (oldKey === undefined || oldKey.installationId !== source.binding.installationId || oldKey.profileId !== source.binding.profileId
    || oldKey.keyId !== source.key.keyId) throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_UNSUPPORTED");
  const secret = Buffer.from(oldKey.key, "base64");
  if (secret.length !== 32 || secret.toString("base64") !== oldKey.key) throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_UNSUPPORTED");
  const priorDigest = metadata.success && metadata.data.legacyWitness === true ? digest(encodePrivate(oldKey)) : digest(old.bytes);
  if (priorDigest !== source.key.file.digest) throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_UNSUPPORTED");
  return { oldKey, secret };
}

export function prepareStoppedCanonicalCredentials(admission: RuntimeAdmission, claim: StoppedControlProfileInventory,
  operationId: string, data: Readonly<{ records: Readonly<Record<CanonicalCredentialKind, CanonicalCredentialRecord>>; retired: readonly string[] }>): CanonicalCredentialConversionPlan {
  const { records, retired } = data;
  const source = requireRuntimeAdmission(admission).stopped.readStoppedControlCredentialInventorySource(claim);
  if (source.credentialFormat !== "legacy") throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_UNSUPPORTED");
  const assertCurrent = () => { admission.stopped.readStoppedControlCredentialInventorySource(claim); source.revalidateSource(); };
  const paths = fixedCanonicalPaths(source.machineRoot, source.stateRoot, source.binding), ancestry = new Map<string, DirectoryIdentity>();
  try {
    assertCurrent();
    if (!noSymlinkAncestry(paths.directory, ancestry)) throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_UNSUPPORTED");
    if (readPrivateFile(paths.operationPath, { label: "lock", maxBytes: 100 * 1024 * 1024 }) !== undefined) throw new CredentialMaintenanceHold("CREDENTIAL_OPERATION_PENDING");
    const old = readPrivateFile(paths.headPath, { label: "lock", maxBytes });
    if (old === undefined || !sameDirectory(old.identity, source.key.file)) throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_UNSUPPORTED");
    const { oldKey, secret } = readConversionKey(source, old);
    const duo = records.duo.value === null ? { credentials: [] } : DuoCredentialRecordSchema.parse(records.duo.value);
    if (duo.credentials.length !== 0) throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_COUNTER_UNPROVED");
    const key = NativeKey.parse({ schemaVersion: 2, ...source.binding, keyId: oldKey.keyId, keyDigest: digest(secret) });
    const body = ActiveHeadBody.parse({ schemaVersion: 1, state: "active", ...source.binding,
      generation: increment(source.head.epoch), revision: 0, key, counters: [], retired });
    const head = ActiveHead.parse({ ...body, mac: headMac(body, secret) });
    const operation = CreateOperation.parse({ schemaVersion: 1, kind: "create", ...source.binding, operationId, head,
      priorHead: { state: "present", ...fileIdentityObservation(old.identity, { preserveSafeNumbers: true }), digest: digest(old.bytes) }, files: kinds.map(kind => {
        assertCurrent();
        if (!noSymlinkAncestry(dirname(paths.records[kind]), ancestry) && kind !== "duo") throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_UNSUPPORTED");
        const prior = readPrivateFile(paths.records[kind], { label: "protected.json", maxBytes }), bytes = seal(head, secret, kind, records[kind]);
        open(head, secret, kind, bytes);
        return { kind, digest: digest(bytes), bytes: bytes.toString("base64"),
          prior: prior === undefined ? { state: "absent" } : { state: "present", ...fileIdentityObservation(prior.identity, { preserveSafeNumbers: true }), digest: digest(prior.bytes) } };
      }) });
    assertCurrent(); return deepFreeze({ operation, digest: digest(encode(operation)) });
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) { admission.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission }); }
    throw error;
  }
}

function publishConversion(paths: ReturnType<typeof fixedCanonicalPaths>, operation: z.infer<typeof CreateOperation>, bytes: Buffer, assertCurrent: () => void) {
  assertCurrent();
  let saved = readPrivateFile(paths.operationPath, { label: "lock", maxBytes: 100 * 1024 * 1024 });
  const current = readPrivateFile(paths.headPath, { label: "lock", maxBytes });
  if (saved === undefined && current !== undefined && current.bytes.equals(encode(operation.head))) {
    const key = authenticateHead(operation.head); inspectCreatePrefix(paths, operation, key, assertCurrent); return;
  }
  if (saved === undefined) {
    if (!matchesPrior(current, operation.priorHead) || current === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    const publishIntent = () => { assertCurrent(); writePrivateStage(paths.operationPath, bytes); fsyncPath(paths.operations); };
    const legacy = Binding.extend({ schemaVersion: z.literal(1), keyId: z.uuid(), key: z.string() }).safeParse(parse(current.bytes));
    if (legacy.success) {
      assertCurrent();
      credentialKeyCustody.importStoppedLegacy(legacy.data, metadata => {
        if (canonicalJsonStringify(metadata) !== canonicalJsonStringify(operation.head.key)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
        publishIntent();
      });
    } else { assertCurrent(); authenticateHead(operation.head); publishIntent(); }
    saved = readPrivateFile(paths.operationPath, { label: "lock", maxBytes: 100 * 1024 * 1024 });
  }
  if (saved === undefined || !saved.bytes.equals(bytes)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  let key: Buffer;
  try { assertCurrent(); key = authenticateHead(operation.head); }
  catch (cause) { throw new CredentialMaintenanceHold("CREDENTIAL_CREATE_KEY_MISSING", { cause }); }
  publishCreate(paths, operation, saved, { secret: key, assertCurrent });
}

export function publishStoppedCanonicalCredentials(admission: RuntimeAdmission, claim: StoppedControlProfileInventory,
  input: CanonicalCredentialConversionPlan): void {
  const source = requireRuntimeAdmission(admission).stopped.readStoppedControlCredentialInventorySource(claim);
  if (source.credentialFormat !== "legacy") throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_UNSUPPORTED");
  const operation = CreateOperation.parse(input.operation), bytes = encode(operation);
  if (digest(bytes) !== input.digest || operation.installationId !== source.binding.installationId || operation.profileId !== source.binding.profileId
    || operation.head.key.keyId !== source.key.keyId || operation.head.generation !== increment(source.head.epoch)
    || operation.priorHead.state !== "present") throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_UNSUPPORTED");
  const paths = fixedCanonicalPaths(source.machineRoot, source.stateRoot, source.binding), ancestry = new Map<string, DirectoryIdentity>();
  const assertCurrent = () => {
    const held = admission.stopped.readStoppedControlCredentialInventorySource(claim);
    held.assertCanonicalPublication(operation.operationId, input.digest);
    for (const path of [paths.directory, paths.operations, ...Object.values(paths.records).map(dirname)]) {
      if (!noSymlinkAncestry(path, ancestry)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    }
  };
  try {
    source.assertCanonicalPublication(operation.operationId, input.digest);
    for (const path of [paths.operations, dirname(paths.records.duo)]) {
      admission.stopped.readStoppedControlCredentialInventorySource(claim).assertCanonicalPublication(operation.operationId, input.digest);
      ensureChildDirectory(paths.machine, path, "canonical credentials", { creationMode: 0o700, requiredMode: 0o700 });
    }
    withPrivateFileLock(paths.directory, `.${source.binding.profileId}.writer.lock`, () => publishConversion(paths, operation, bytes, assertCurrent));
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) { admission.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission }); }
    throw error;
  }
}
