import { readdirSync } from "node:fs";
import { dirname } from "node:path";
import type { SignUpOperation } from "../../../models/profiles/profile.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { fsyncPath, writePrivateStage } from "../private-path.js";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners } from "../source-closure.js";
import { credentialKeyCustody } from "./credential-key-custody.js";
import { ensureChildDirectory, noSymlinkAncestry, readPrivateFile, withPrivateFileLock, type DirectoryIdentity } from "./credential-safe-file.js";
import { ActiveHeadBody, ActiveHead, CanonicalCredentialHeadSchema, maxBytes } from "./canonical-credential-format.js";
import { encode, digest, parse, headMac, authenticateHead, seal, open } from "./canonical-credential-crypto.js";
import { kinds, CreateOperation, canonicalCredentialHeadReading, canonicalPaths } from "./canonical-credential-paths.js";
import { inspectCreatePrefix, publishCreate } from "./canonical-credential-prefix.js";
import { inspectCanonicalNamespace } from "./canonical-credential-namespace.js";
import { type CanonicalCredentialRecord, CanonicalCredentialError, CredentialMaintenanceHold } from "./canonical-credential-errors.js";

type Signup = {
  paths: ReturnType<typeof canonicalPaths>; initialization: SignUpOperation["credentials"]; protectedRecord: CanonicalCredentialRecord;
  assertCurrent: () => void; ancestry: Map<string, DirectoryIdentity>;
};

function verifyExistingHead({ paths, initialization, assertCurrent, ancestry }: Signup, head: NonNullable<ReturnType<typeof readPrivateFile>>) {
  const parsed = CanonicalCredentialHeadSchema.safeParse(parse(head.bytes));
  const reading = canonicalCredentialHeadReading(parsed.success ? parsed.data : "unparseable", "absent");
  if (!("head" in reading) || reading.state !== "active" || reading.head.installationId !== paths.binding.installationId
    || reading.head.profileId !== paths.binding.profileId || reading.head.key.keyId !== initialization.keyId) throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_REQUIRED");
  const current = reading.head, key = authenticateHead(current);
  inspectCanonicalNamespace({ paths, head: current, key, owned: new Map(), assertCurrent, ancestry });
  for (const kind of kinds) {
    assertCurrent();
    const file = readPrivateFile(paths.records[kind], { label: "protected.json", maxBytes });
    if (file === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    open(current, key, kind, file.bytes);
  }
}

function stageSignup({ paths, initialization, assertCurrent, protectedRecord }: Signup) {
  for (const path of Object.values(paths.records)) if (readPrivateFile(path, { label: "protected.json", maxBytes }) !== undefined) throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_REQUIRED");
  if (readdirSync(dirname(paths.records.protected)).length !== 0
    || readdirSync(dirname(paths.records.duo)).some(name => name.startsWith(`.${paths.binding.profileId}.`))
    || readdirSync(paths.directory).some(name => name.startsWith(`.${paths.binding.profileId}.`) && name !== `.${paths.binding.profileId}.writer.lock`)) throw new CredentialMaintenanceHold("CREDENTIAL_OPERATION_PENDING");
  assertCurrent();
  credentialKeyCustody.create({ ...paths.binding, keyId: initialization.keyId }, (key, secret) => {
    const body = ActiveHeadBody.parse({ schemaVersion: 1, state: "active", ...paths.binding, generation: 1, revision: 0,
      key, counters: [], retired: [] });
    const head = ActiveHead.parse({ ...body, mac: headMac(body, secret) });
    const records = { protected: protectedRecord, duo: { revision: 0, value: null }, chatgpt: { revision: 0, value: null } };
    const operation = CreateOperation.parse({ schemaVersion: 1, kind: "create", ...paths.binding, operationId: initialization.operationId, head, priorHead: { state: "absent" },
      files: kinds.map(kind => { const bytes = seal(head, secret, kind, records[kind]); return { kind, digest: digest(bytes), prior: { state: "absent" }, bytes: bytes.toString("base64") }; }) });
    assertCurrent(); writePrivateStage(paths.operationPath, encode(operation)); fsyncPath(paths.operations); assertCurrent();
  });
}

function publishSignup(context: Signup) {
  const { paths, assertCurrent } = context;
  assertCurrent();
  let saved = readPrivateFile(paths.operationPath, { label: "lock", maxBytes: 100 * 1024 * 1024 });
  if (saved === undefined) {
    const head = readPrivateFile(paths.headPath, { label: "lock", maxBytes });
    if (head !== undefined) {
      return verifyExistingHead(context, head);
    }
    stageSignup(context);
    saved = readPrivateFile(paths.operationPath, { label: "lock", maxBytes: 100 * 1024 * 1024 });
  }
  if (saved === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNCERTAIN");
  const operation = readSignupOperation(context, saved.bytes);
  let secret: Buffer;
  try { secret = authenticateHead(operation.head); }
  catch (cause) { throw new CredentialMaintenanceHold("CREDENTIAL_CREATE_KEY_MISSING", { cause }); }
  inspectCreatePrefix(paths, operation, secret, assertCurrent);
  if (operation.priorHead.state !== "absent" || operation.files.some(file => file.prior.state !== "absent")) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  publishCreate(paths, operation, saved, { secret, assertCurrent });
}

function readSignupOperation({ paths, initialization }: Signup, bytes: Buffer) {
  const operation = CreateOperation.parse(parse(bytes));
  if (operation.operationId !== initialization.operationId || operation.installationId !== paths.binding.installationId
    || operation.profileId !== paths.binding.profileId || operation.head.installationId !== paths.binding.installationId
    || operation.head.profileId !== paths.binding.profileId || operation.head.key.keyId !== initialization.keyId
    || new Set(operation.files.map(file => file.kind)).size !== 3) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  return operation;
}

export function initializeCanonicalCredentials(machine: RuntimeAdmission, profile: RuntimeAdmission,
  input: SignUpOperation, protectedRecord: CanonicalCredentialRecord): void {
  requireRuntimeAdmission(machine);
  const admission = requireRuntimeAdmission(profile), paths = canonicalPaths(admission), ancestry = new Map<string, DirectoryIdentity>();
  const assertCurrent = () => {
    machine.profiles.assertCanonicalCredentialCreation(admission, input);
    if (!noSymlinkAncestry(admission.stateRoot, ancestry)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  };
  try {
    assertCurrent();
    const initialization = input.credentials;
    if (initialization.generation !== 1) throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_REQUIRED");
    for (const [parent, path] of [[paths.machine, paths.directory], [paths.machine, paths.operations],
      [paths.machine, dirname(paths.records.duo)], [admission.stateRoot, dirname(paths.records.protected)]] as const) {
      assertCurrent();
      ensureChildDirectory(parent, path, "canonical credentials", { creationMode: 0o700, requiredMode: 0o700 });
    }
    withPrivateFileLock(paths.directory, `.${paths.binding.profileId}.writer.lock`, () => {
      publishSignup({ paths, initialization, assertCurrent, ancestry, protectedRecord });
    });
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) {
      machine.retainSourceClosure(error); profile.retainSourceClosure(error);
      retainUnprovedSourceOwners(error, { admission: { machine, profile } });
    }
    throw error;
  }
}
