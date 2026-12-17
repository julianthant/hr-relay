import { timingSafeEqual } from "node:crypto";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { hasUnprovedSourceClosure } from "../source-closure.js";
import { sameDirectory, assertPrivateFileLockBytes, noSymlinkAncestry, PrivateFileReadTransitionError, readPrivateFile, statDirectory, type DirectoryIdentity } from "./credential-safe-file.js";
import { ActiveHead, Frame, type Head, maxBytes } from "./canonical-credential-format.js";
import { parse, headMac, open } from "./canonical-credential-crypto.js";
import { canonicalPaths } from "./canonical-credential-paths.js";
import { type CanonicalCredentialKind, CanonicalCredentialError, CredentialMaintenanceHold } from "./canonical-credential-errors.js";

type OwnedStages = ReadonlyMap<string, Readonly<{ bytes: Buffer; kind?: CanonicalCredentialKind; identity?: DirectoryIdentity }>>;
type Namespace = {
  paths: ReturnType<typeof canonicalPaths>; head: Head; key: Buffer; owned: OwnedStages; assertCurrent: () => void;
  ancestry?: Map<string, DirectoryIdentity>; abandonedStages?: ReadonlySet<string>;
};

function validatePrivateLock(bytes: Buffer): void {
  try { assertPrivateFileLockBytes(bytes); }
  catch (error) { throw new CanonicalCredentialError("CREDENTIAL_BUSY", { cause: error }); }
}
function writerLockPresent({ paths, assertCurrent }: Namespace): boolean {
  const writerLockPath = join(paths.directory, `.${paths.binding.profileId}.writer.lock`);
  assertCurrent(); const lock = readPrivateFile(writerLockPath, { label: "nonce lock", maxBytes: 4096 });
  if (lock === undefined) return false;
  validatePrivateLock(lock.bytes); return true;
}

function inspectLock(context: Namespace, directory: string, name: string, path: string) {
  const { paths, assertCurrent } = context;
  if (directory === paths.directory && (name === `.${paths.binding.profileId}.writer.lock` || name === `.${paths.binding.profileId}.chatgpt.lock`)) {
    if (name === `.${paths.binding.profileId}.writer.lock`) {
      if (!writerLockPresent(context)) throw new CanonicalCredentialError("CREDENTIAL_BUSY");
    } else {
      assertCurrent(); const lock = readPrivateFile(path, { label: "nonce lock", maxBytes: 4096 });
      if (lock === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
      validatePrivateLock(lock.bytes);
    }
    return true;
  }
  return false;
}

function readStage(path: string, expected: boolean) {
  let stage: ReturnType<typeof readPrivateFile>;
  try { stage = readPrivateFile(path, { label: "protected.json", maxBytes }); }
  catch (error) {
    if (expected && error instanceof PrivateFileReadTransitionError && !hasUnprovedSourceClosure(error)) {
      throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE", { cause: error });
    }
    const cause = error instanceof Error ? error.cause : undefined;
    const isEnoent = (value: unknown) => value !== null && typeof value === "object"
      && "code" in value && value.code === "ENOENT";
    if (!expected && !hasUnprovedSourceClosure(error) && (isEnoent(error) || isEnoent(cause))) {
      throw new CanonicalCredentialError("CREDENTIAL_BUSY", { cause: error });
    }
    throw error;
  }
  return stage;
}

function inspectStage(context: Namespace, path: string, directory: string, profileDirectory: boolean) {
  const { owned, assertCurrent } = context;
  const expected = owned.get(path);
  if (expected === undefined && writerLockPresent(context)) throw new CanonicalCredentialError("CREDENTIAL_BUSY");
  assertCurrent();
  const stage = readStage(path, expected !== undefined);
  if (stage === undefined) {
    if (expected === undefined) throw new CanonicalCredentialError("CREDENTIAL_BUSY");
    throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  }
  if (expected === undefined) {
    if (writerLockPresent(context)) throw new CanonicalCredentialError("CREDENTIAL_BUSY");
    throw new CredentialMaintenanceHold("CREDENTIAL_OPERATION_PENDING");
  }
  authenticateStage(context, { directory, profileDirectory }, stage, expected);
}

function authenticateStage({ paths, head, key }: Namespace, { directory, profileDirectory }: { directory: string; profileDirectory: boolean },
  stage: NonNullable<ReturnType<typeof readPrivateFile>>, expected: NonNullable<ReturnType<OwnedStages["get"]>>) {
  if (directory === paths.directory) {
    const candidate = ActiveHead.parse(parse(stage.bytes)), { mac, ...body } = candidate;
    if (candidate.profileId !== head.profileId || candidate.installationId !== head.installationId || candidate.generation !== head.generation
      || canonicalJsonStringify(candidate.key) !== canonicalJsonStringify(head.key)
      || !timingSafeEqual(Buffer.from(mac, "hex"), Buffer.from(headMac(body, key), "hex"))) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  } else {
    const header = Frame.parse(parse(stage.bytes));
    if (profileDirectory ? header.kind === "duo" : header.kind !== "duo") throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    open(head, key, header.kind, stage.bytes);
    if (expected.kind !== header.kind) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  }
  if (!stage.bytes.equals(expected.bytes) || expected.identity === undefined
    || !sameDirectory(stage.identity, expected.identity)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
}

export function inspectCanonicalNamespace(context: Namespace): void {
  const { paths, ancestry = new Map<string, DirectoryIdentity>(), assertCurrent, abandonedStages } = context;
  for (const directory of [dirname(paths.records.protected), dirname(paths.records.duo), paths.directory]) {
    assertCurrent();
    if (!noSymlinkAncestry(directory, ancestry)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    statDirectory(directory, "canonical credential directory", 0o700);
    for (const name of readdirSync(directory)) {
      const profileDirectory = directory === dirname(paths.records.protected);
      if (profileDirectory && (name === "protected.json" || name === "chatgpt-account.json")) continue;
      if (!profileDirectory && !name.startsWith(`.${paths.binding.profileId}.`)) continue;
      const path = join(directory, name);
      if (inspectLock(context, directory, name, path)) continue;
      if (abandonedStages?.has(path)) continue;
      if (!name.endsWith(".canonical.tmp")) throw new CredentialMaintenanceHold("CREDENTIAL_OPERATION_PENDING");
      inspectStage(context, path, directory, profileDirectory);
    }
  }
}
