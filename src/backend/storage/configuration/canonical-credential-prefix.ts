import { lstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { fsyncPath, replacePrivateFile, writePrivateStage } from "../private-path.js";
import { sameDirectory, assertPrivateFileLockBytes, readPrivateFile, removeExactPath } from "./credential-safe-file.js";
import { maxBytes } from "./canonical-credential-format.js";
import { encode, digest, parse, increment, authenticateHead, open } from "./canonical-credential-crypto.js";
import { kinds, PriorFile, CreateOperation, ErasePlan, EraseOperation, canonicalPaths } from "./canonical-credential-paths.js";
import { type CanonicalCredentialKind, CanonicalCredentialError, CredentialMaintenanceHold } from "./canonical-credential-errors.js";

function createStage(paths: ReturnType<typeof canonicalPaths>, operationId: string, kind: CanonicalCredentialKind): string {
  return join(dirname(paths.records[kind]), `.${paths.binding.profileId}.${operationId}.${kind}.canonical.tmp`);
}
export function matchesPrior(file: ReturnType<typeof readPrivateFile>, prior: z.infer<typeof PriorFile>): boolean {
  return prior.state === "absent" ? file === undefined : file !== undefined && digest(file.bytes) === prior.digest
    && sameDirectory(file.identity, prior);
}
type Paths = ReturnType<typeof canonicalPaths>;
type Creation = z.infer<typeof CreateOperation>;
type Erasure = z.infer<typeof EraseOperation>;

function inspectCreationFiles(paths: Paths, operation: Creation, key: Buffer, assertCurrent: () => void) {
  let firstPending: CanonicalCredentialKind | undefined;
  const allowed = new Set<string>(Object.values(paths.records));
  for (const kind of kinds) {
    const file = operation.files.find(file => file.kind === kind);
    if (file === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    const bytes = Buffer.from(file.bytes, "base64");
    if (bytes.toString("base64") !== file.bytes || digest(bytes) !== file.digest) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    open(operation.head, key, kind, bytes);
    assertCurrent(); const current = readPrivateFile(paths.records[kind], { label: "protected.json", maxBytes });
    const published = current !== undefined && current.bytes.equals(bytes);
    if (published ? firstPending !== undefined : !matchesPrior(current, file.prior)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    if (!published && firstPending === undefined) firstPending = kind;
    const stagePath = createStage(paths, operation.operationId, kind);
    assertCurrent(); const stage = readPrivateFile(stagePath, { label: "protected.json", maxBytes });
    if (stage === undefined) continue;
    open(operation.head, key, kind, stage.bytes);
    if (published || firstPending !== kind || !stage.bytes.equals(bytes)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    allowed.add(stagePath);
  }
  return { missing: firstPending !== undefined, allowed };
}

function inspectCreationDirectories(paths: Paths, operation: Creation, assertCurrent: () => void, { allowed, published }: { allowed: Set<string>; published: boolean }) {
  const writer = join(paths.directory, `.${paths.binding.profileId}.writer.lock`);
  assertCurrent(); const lock = readPrivateFile(writer, { label: "lock", maxBytes: 4096 });
  if (lock !== undefined) { assertPrivateFileLockBytes(lock.bytes); allowed.add(writer); }
  for (const directory of [dirname(paths.records.protected), dirname(paths.records.duo), paths.directory]) {
    assertCurrent();
    if (lstatSync(directory, { throwIfNoEntry: false }) === undefined && directory === dirname(paths.records.duo)
      && operation.files.find(file => file.kind === "duo")?.prior.state === "absent" && !published) continue;
    for (const name of readdirSync(directory)) {
      if (directory !== dirname(paths.records.protected) && !name.startsWith(`.${paths.binding.profileId}.`)) continue;
      if (!allowed.has(join(directory, name))) throw new CredentialMaintenanceHold("CREDENTIAL_OPERATION_PENDING");
    }
  }
}

export function inspectCreatePrefix(paths: ReturnType<typeof canonicalPaths>, operation: z.infer<typeof CreateOperation>, key: Buffer, assertCurrent: () => void): void {
  if (operation.installationId !== paths.binding.installationId || operation.profileId !== paths.binding.profileId
    || operation.head.installationId !== paths.binding.installationId || operation.head.profileId !== paths.binding.profileId
    || operation.files.some((file, index) => file.kind !== kinds[index])) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  inspectCreationHead(paths, operation, key, assertCurrent);
}

function inspectCreationHead(paths: Paths, operation: Creation, key: Buffer, assertCurrent: () => void) {
  const { missing, allowed } = inspectCreationFiles(paths, operation, key, assertCurrent);
  const headBytes = encode(operation.head), headStage = join(paths.directory, `.${paths.binding.profileId}.${operation.operationId}.head.canonical.tmp`);
  assertCurrent(); const current = readPrivateFile(paths.headPath, { label: "lock", maxBytes });
  const published = current !== undefined && current.bytes.equals(headBytes);
  if (published && missing || !published && !matchesPrior(current, operation.priorHead)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  assertCurrent(); const stage = readPrivateFile(headStage, { label: "lock", maxBytes });
  if (stage !== undefined) {
    if (missing || published || !stage.bytes.equals(headBytes)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    allowed.add(headStage);
  }
  inspectCreationDirectories(paths, operation, assertCurrent, { allowed, published });
}

function validateErasure(paths: Paths, operation: Erasure) {
  const { planDigest, ...plannedHead } = operation.head;
  if (planDigest !== digest(encode(ErasePlan.parse({ ...operation, head: plannedHead })))) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  if (operation.installationId !== paths.binding.installationId || operation.profileId !== paths.binding.profileId
    || operation.head.operationId !== operation.operationId || operation.files.some((file, index) => file.kind !== kinds[index])
    || operation.priorHead.installationId !== paths.binding.installationId || operation.priorHead.profileId !== paths.binding.profileId
    || operation.head.installationId !== paths.binding.installationId || operation.head.profileId !== paths.binding.profileId
    || canonicalJsonStringify(operation.head.key) !== canonicalJsonStringify(operation.priorHead.key)
    || operation.head.generation !== increment(operation.priorHead.generation)
    || canonicalJsonStringify(operation.head.counters) !== canonicalJsonStringify(operation.priorHead.counters)
    || [...operation.priorHead.retired, ...operation.priorHead.counters.map(counter => counter.credentialId)]
      .some(credentialId => !operation.head.retired.includes(credentialId))) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
}

function inspectErasureFiles(paths: Paths, operation: Erasure, assertCurrent: () => void, erased: boolean) {
  let foundPresent = false;
  for (const kind of kinds) {
    const expected = operation.files.find(file => file.kind === kind);
    if (expected === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    assertCurrent(); const current = readPrivateFile(paths.records[kind], { label: "protected.json", maxBytes });
    if (current === undefined) {
      if (!erased || foundPresent) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    } else {
      foundPresent = true;
      if (digest(current.bytes) !== expected.digest || !sameDirectory(current.identity, expected)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    }
  }
}

export function inspectErasePrefix(paths: ReturnType<typeof canonicalPaths>, operation: z.infer<typeof EraseOperation>,
  assertCurrent: () => void): Readonly<{ erased: boolean; headBytes: Buffer }> {
  validateErasure(paths, operation);
  assertCurrent();
  if (readdirSync(dirname(paths.records.protected)).some(name => name !== "protected.json" && name !== "chatgpt-account.json")
    || readdirSync(dirname(paths.records.duo)).some(name => name.startsWith(`.${paths.binding.profileId}.`))
    || readdirSync(paths.directory).some(name => name.startsWith(`.${paths.binding.profileId}.`)
      && name !== `.${paths.binding.profileId}.writer.lock` && name !== `.${paths.binding.profileId}.${operation.operationId}.erase.tmp`)) throw new CredentialMaintenanceHold("CREDENTIAL_OPERATION_PENDING");
  assertCurrent(); const headFile = readPrivateFile(paths.headPath, { label: "lock", maxBytes });
  if (headFile === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  const headBytes = encode(operation.head), erased = headFile.bytes.equals(headBytes);
  if (!erased && (digest(headFile.bytes) !== operation.priorHeadFile.digest
    || !sameDirectory(headFile.identity, operation.priorHeadFile)
    || canonicalJsonStringify(parse(headFile.bytes)) !== canonicalJsonStringify(operation.priorHead))) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  inspectErasureFiles(paths, operation, assertCurrent, erased);
  if (!erased) { assertCurrent(); authenticateHead(operation.priorHead); }
  const stagePath = join(paths.directory, `.${paths.binding.profileId}.${operation.operationId}.erase.tmp`);
  assertCurrent(); const stage = readPrivateFile(stagePath, { label: "lock", maxBytes });
  if (stage !== undefined && (erased || !stage.bytes.equals(headBytes))) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  return { erased, headBytes };
}

function publishCreationFiles(paths: Paths, operation: Creation, secret: Buffer, assertCurrent: () => void) {
  for (const file of operation.files) {
    const bytes = Buffer.from(file.bytes, "base64");
    if (digest(bytes) !== file.digest) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    open(operation.head, secret, file.kind, bytes);
    const path = paths.records[file.kind]; assertCurrent();
    const current = readPrivateFile(path, { label: "protected.json", maxBytes });
    if (current !== undefined && current.bytes.equals(bytes)) continue;
    if (!matchesPrior(current, file.prior)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    const stage = join(dirname(path), `.${paths.binding.profileId}.${operation.operationId}.${file.kind}.canonical.tmp`);
    const existing = readPrivateFile(stage, { label: "protected.json", maxBytes });
    if (existing === undefined) { assertCurrent(); writePrivateStage(stage, bytes); fsyncPath(dirname(stage)); }
    else if (!existing.bytes.equals(bytes)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    inspectCreatePrefix(paths, operation, secret, assertCurrent);
    assertCurrent(); replacePrivateFile(stage, path); fsyncPath(dirname(path));
    const published = readPrivateFile(path, { label: "protected.json", maxBytes });
    if (published === undefined || !published.bytes.equals(bytes)) throw new CanonicalCredentialError("CREDENTIAL_UNCERTAIN");
  }
}

export function publishCreate(paths: Paths, operation: Creation, saved: NonNullable<ReturnType<typeof readPrivateFile>>,
  { secret, assertCurrent }: { secret: Buffer; assertCurrent: () => void }) {
  inspectCreatePrefix(paths, operation, secret, assertCurrent);
  publishCreationFiles(paths, operation, secret, assertCurrent);
  assertCurrent();
  const current = readPrivateFile(paths.headPath, { label: "lock", maxBytes }), bytes = encode(operation.head);
  if (current === undefined || !current.bytes.equals(bytes)) {
    if (!matchesPrior(current, operation.priorHead)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    const stage = join(paths.directory, `.${paths.binding.profileId}.${operation.operationId}.head.canonical.tmp`);
    const existing = readPrivateFile(stage, { label: "lock", maxBytes });
    if (existing === undefined) { assertCurrent(); writePrivateStage(stage, bytes); fsyncPath(paths.directory); }
    else if (!existing.bytes.equals(bytes)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    inspectCreatePrefix(paths, operation, secret, assertCurrent);
    assertCurrent(); replacePrivateFile(stage, paths.headPath); fsyncPath(paths.directory);
  }
  const after = readPrivateFile(paths.headPath, { label: "lock", maxBytes });
  if (after === undefined || !after.bytes.equals(bytes)) throw new CanonicalCredentialError("CREDENTIAL_UNCERTAIN");
  assertCurrent(); authenticateHead(operation.head);
  inspectCreatePrefix(paths, operation, secret, assertCurrent);
  assertCurrent(); removeExactPath(paths.operationPath, saved.identity, false, "credential-create-operation-changed"); fsyncPath(paths.operations);
}
