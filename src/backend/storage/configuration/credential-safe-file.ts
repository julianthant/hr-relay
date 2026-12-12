import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { sameDirectory, fileIdentityObservation, fileTimestampMilliseconds, privateFileNumber, fileStatus, descriptorStatus, fileModified, fileChanged, type DirectoryIdentity } from "../file-identity.js";
export { sameDirectory, privateFileNumber, numericFileIdentity, fileIdentityObservation, type DirectoryIdentity } from "../file-identity.js";
import { systemClock } from "../../../rules/time/clock.js";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners, retainAuthoritySourceClosure } from "../source-closure.js";
import { createPrivateDirectory, fsyncPath, privatePathRejects } from "../private-path.js";
import { closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync, readSync, unlinkSync, writeFileSync, readdirSync, type Stats, type BigIntStats } from "node:fs";
import { join, parse, relative, resolve } from "node:path";
import { z } from "zod";

export const CREDENTIAL_DIRECTORY_MODE = 0o700;
const CREDENTIAL_FILE_MODE = 0o600;

export class PrivateFileReadTransitionError extends Error {
  constructor(message: string) { super(message); this.name = "PrivateFileReadTransitionError"; }
}

export interface CredentialInventory {
  readonly entriesAbsent: boolean;
  readonly protectedPlaintext: boolean;
  readonly stagePlaintext: boolean;
  readonly backupPlaintext: readonly string[];
  readonly unknownFormats: readonly string[];
  readonly inventoryMissing: boolean;
  readonly loginDataUcSdRows: number | "unreadable" | "absent";
  readonly logoutComplete: boolean;
}

export function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

export function noSymlinkAncestry(path: string, identities: Map<string, DirectoryIdentity>): boolean {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  const segments = absolute.slice(root.length).split(/[/\\]+/u).filter((segment) => segment !== "");
  let cursor = root;
  const paths = [root, ...segments.map((segment) => { cursor = join(cursor, segment); return cursor; })];
  for (const component of paths) {
    const status = process.platform === "win32"
      ? lstatSync(component, { bigint: true, throwIfNoEntry: false })
      : lstatSync(component, { throwIfNoEntry: false });
    const prior = identities.get(component);
    if (status === undefined) {
      if (prior !== undefined) throw new Error("directory-integrity: credential ancestor disappeared");
      return false;
    }
    if (status.isSymbolicLink()) throw new Error("directory-integrity: credential path ancestry contains a symbolic link");
    if (!status.isDirectory()) throw new Error("directory-integrity: credential path ancestry contains a non-directory");
    if (privatePathRejects(component, status, "ancestor")) {
      throw new Error("directory-integrity: credential ancestor is group/world-writable without sticky protection or has an untrusted owner");
    }
    const observed = { device: status.dev, inode: status.ino };
    if (prior !== undefined && !sameDirectory(prior, observed)) throw new Error("directory-integrity: credential ancestor identity changed");
    identities.set(component, observed);
  }
  return true;
}

export function statDirectory(path: string, label: string, exactMode?: typeof CREDENTIAL_DIRECTORY_MODE): DirectoryIdentity {
  let status;
  try {
    status = process.platform === "win32" ? lstatSync(path, { bigint: true }) : lstatSync(path);
  } catch {
    throw new Error(`directory-integrity: ${label} is unavailable`);
  }
  if (!status.isDirectory() || status.isSymbolicLink()) {
    throw new Error(`directory-integrity: ${label} is not a private directory`);
  }
  if (privatePathRejects(path, status, "owner")) {
    throw new Error(`directory-integrity: ${label} is owned by another user`);
  }
  if (exactMode !== undefined && privatePathRejects(path, status, "directory-0700")) {
    throw new Error(`directory-integrity: ${label} permissions must be 0700`);
  }
  return { device: status.dev, inode: status.ino };
}

function equalByteCount(byteLength: number, size: number | bigint): boolean {
  return typeof size === "bigint" ? BigInt(byteLength) === size : byteLength === size;
}

export function removeExactPath(
  path: string,
  expected: Parameters<typeof sameDirectory>[1],
  missingIsSettled: boolean,
  changedMessage: string,
): boolean {
  let status;
  try {
    status = fileStatus(path, true);
  } catch (error) {
    throw new Error(changedMessage, { cause: error });
  }
  if (status === undefined) {
    if (missingIsSettled) return false;
    throw new Error(changedMessage);
  }
  if (!status.isFile() || status.isSymbolicLink()
    || !sameDirectory({ device: status.dev, inode: status.ino }, expected)
    || privatePathRejects(path, status, "owner")) {
    throw new Error(changedMessage);
  }
  unlinkSync(path);
  return true;
}

export function ensureChildDirectory(
  parent: string,
  child: string,
  label: string,
  creationMode: number,
  requiredMode?: typeof CREDENTIAL_DIRECTORY_MODE,
): void {
  statDirectory(parent, `${label} parent`);
  try {
    createPrivateDirectory(child, { mode: creationMode });
    fsyncPath(parent);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") {
      throw new Error(`directory-integrity: ${label} could not be created`, { cause: error });
    }
  }
  statDirectory(child, label, requiredMode);
}

interface PrivateFileOptions {
  readonly label: "protected.json" | "lock" | "nonce lock" | "ChatGPT" | "Duo credential" | "erasure journal" | "authority database" | "managed data" | "launcher";
  readonly maxBytes: number;
  readonly allowedLinkCounts?: readonly number[];
}

export function readPrivateFile(path: string, options: PrivateFileOptions): { bytes: Buffer; identity: DirectoryIdentity; stat: Stats | BigIntStats } | undefined {
  return readCheckedPrivateFile(path, options, descriptor => {
    const bytes = readFileSync(descriptor);
    return { bytes, byteLength: bytes.byteLength };
  });
}

export function digestPrivateAuthorityFile(path: string) {
  return readCheckedPrivateFile(path, { label: "authority database", maxBytes: Number.MAX_SAFE_INTEGER }, (descriptor, size) => {
    const hash = createHash("sha256"), chunk = Buffer.allocUnsafe(64 * 1024);
    let byteLength = 0, count: number;
    while (byteLength <= size && (count = readSync(descriptor, chunk, 0, chunk.length, null)) !== 0) {
      hash.update(chunk.subarray(0, count));
      byteLength += count;
    }
    return { digest: hash.digest("hex"), byteLength };
  });
}

function readCheckedPrivateFile<Result extends { byteLength: number }>(path: string, options: PrivateFileOptions,
  read: (descriptor: number, size: number | bigint) => Result): (Omit<Result, "byteLength"> & { identity: DirectoryIdentity; stat: Stats | BigIntStats }) | undefined {
  const { label, maxBytes, allowedLinkCounts = [1] } = options;
  const ordinary = label === "authority database" || label === "managed data";
  const nonce = label === "nonce lock", lock = label === "lock" || nonce, record = lock || label === "protected.json" || label === "ChatGPT" || label === "Duo credential" || label === "erasure journal" || label === "launcher" || ordinary;
  const rule = ordinary ? "group-write" : "file-0600";
  const unavailable = lock ? "directory-integrity: credential lock is unavailable" : `credential store ${label} is unavailable`;
  const invalid = lock ? "directory-integrity: credential lock permissions or identity are invalid" : `directory-integrity: ${label} permissions or identity are invalid`;
  let pathStatus;
  try { pathStatus = fileStatus(path, true); }
  catch (error) { throw new Error(unavailable, { cause: error }); }
  if (pathStatus === undefined) return undefined;
  if (!pathStatus.isFile() || pathStatus.isSymbolicLink() || !allowedLinkCounts.includes(privateFileNumber(pathStatus.nlink))
    || privatePathRejects(path, pathStatus, lock || record ? rule : "owner")) {
    throw new Error(lock || record ? invalid : "directory-integrity: protected.json must be one private regular file");
  }
  let descriptor;
  try { descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if (nonce && errorCode(error) === "ENOENT") throw new PrivateFileReadTransitionError("credential nonce lock disappeared before open");
    throw new Error(unavailable, { cause: error });
  }
  let descriptorIdentity = pathStatus;
  let result: (Omit<Result, "byteLength"> & { identity: DirectoryIdentity; stat: Stats | BigIntStats }) | undefined;
  let primary: { error: unknown } | undefined;
  try {
    const before = descriptorStatus(descriptor); descriptorIdentity = before;
    if (nonce && privateFileNumber(before.nlink) === 0) throw new PrivateFileReadTransitionError("credential nonce lock disappeared after open");
    if (!before.isFile() || !allowedLinkCounts.includes(privateFileNumber(before.nlink)) || privatePathRejects(path, before, rule)
      || (lock && before.size > maxBytes)) throw new Error(invalid);
    if (before.size > maxBytes) throw new Error(`document-too-large: credential store ${label} exceeds its private bound`);
    const { byteLength, ...content } = read(descriptor, before.size);
    const after = descriptorStatus(descriptor), live = nonce ? fileStatus(path, true) : fileStatus(path);
    if (live === undefined) throw new PrivateFileReadTransitionError("credential nonce lock disappeared during read");
    const completeRead = equalByteCount(byteLength, before.size);
    const moved = lock ? "directory-integrity: credential lock moved while it was read" : `directory-integrity: ${label} moved while it was read`;
    const identityChanged = pathStatus.dev !== before.dev || pathStatus.ino !== before.ino
      || live.dev !== before.dev || live.ino !== before.ino;
    const descriptorStable = before.dev === after.dev && before.ino === after.ino && before.size === after.size
      && before.mode === after.mode && before.uid === after.uid && fileModified(before) === fileModified(after)
      && (before.nlink === after.nlink || (after.nlink === 0 || after.nlink === 0n))
      && (fileChanged(before) === fileChanged(after) || (after.nlink === 0 || after.nlink === 0n));
    const liveSafe = live.isFile() && !live.isSymbolicLink() && allowedLinkCounts.includes(privateFileNumber(live.nlink))
      && !privatePathRejects(path, live, rule) && live.size <= maxBytes;
    const liveMetadataStable = !record || (before.mode === live.mode && before.uid === live.uid && before.nlink === live.nlink);
    if (identityChanged && descriptorStable && completeRead && liveSafe && liveMetadataStable) {
      throw new PrivateFileReadTransitionError(moved);
    }
    const nonceContentChanged = before.size !== after.size || fileModified(before) !== fileModified(after) || fileChanged(before) !== fileChanged(after);
    if (nonce && nonceContentChanged && !identityChanged && before.dev === after.dev && before.ino === after.ino
      && before.mode === after.mode && before.uid === after.uid && before.nlink === after.nlink
      && liveSafe && liveMetadataStable && after.size <= maxBytes && byteLength <= maxBytes) {
      throw new PrivateFileReadTransitionError(moved);
    }
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
      || before.mode !== after.mode || before.uid !== after.uid || before.nlink !== after.nlink
      || fileModified(before) !== fileModified(after) || fileChanged(before) !== fileChanged(after)
      || live.dev !== before.dev || live.ino !== before.ino || !completeRead
      || (record && (before.mode !== live.mode || before.uid !== live.uid || before.nlink !== live.nlink))) {
      throw new Error(moved);
    }
    result = { ...content, stat: after, identity: { device: before.dev, inode: before.ino } };
  } catch (error) { primary = { error }; }
  try { closeSync(descriptor); }
  catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error],
    { descriptor: { descriptor, identity: descriptorIdentity } }); }
  if (primary !== undefined) throw primary.error;
  return result;
}

export function createPrivateLock(path: string, credentialDirectory: string, bytes: Uint8Array, verify: () => boolean): boolean {
  let descriptor: number | undefined;
  try {
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
    descriptor = openSync(path, flags, CREDENTIAL_FILE_MODE);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw new Error("credential store lock could not be created", { cause: error });
  }
  if (descriptor === undefined) return false;
  let createdStatus: Stats | BigIntStats;
  try { createdStatus = descriptorStatus(descriptor); }
  catch (error) {
    try { closeSync(descriptor); }
    catch (cleanup) { throw retainAuthoritySourceClosure([error, cleanup], { descriptor: { descriptor } }); }
    throw error;
  }
  const createdIdentity = { device: createdStatus.dev, inode: createdStatus.ino };
  let preparationError: Error | undefined;
  try {
    if (!createdStatus.isFile() || (createdStatus.nlink !== 1 && createdStatus.nlink !== 1n)
      || privatePathRejects(path, createdStatus, "file-0600")) {
      throw new Error("directory-integrity: new credential lock permissions or identity are invalid");
    }
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
  } catch (error) {
    preparationError = error instanceof Error
      ? new Error("credential store lock could not be made durable", { cause: error })
      : new Error("credential store lock could not be made durable");
  }
  try { closeSync(descriptor); }
  catch (error) { throw retainAuthoritySourceClosure(preparationError === undefined ? [error] : [preparationError, error],
    { descriptor: { descriptor, identity: createdStatus } }); }

  const failWithCleanup = (error: Error): never => {
    try {
      removeExactPath(path, createdIdentity, false, "directory-integrity: new credential lock changed during cleanup");
      fsyncPath(credentialDirectory);
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "credential lock creation failed and its owned file could not be removed",
        { cause: cleanupError },
      );
    }
    throw error;
  };
  if (preparationError !== undefined) failWithCleanup(preparationError);

  try {
    fsyncPath(credentialDirectory);
    if (!verify()) {
      throw new Error("directory-integrity: credential lock differs after creation");
    }
    const published = fileStatus(path);
    if (published.dev !== createdIdentity.device || published.ino !== createdIdentity.inode) {
      throw new Error("directory-integrity: credential lock identity changed after creation");
    }
  } catch (error) {
    failWithCleanup(error instanceof Error
      ? new Error("credential store lock could not be published exactly", { cause: error })
      : new Error("credential store lock could not be published exactly"));
  }
  return true;
}


const PrivateFileLockSchema = z.strictObject({ nonce: z.uuid() });
export function assertPrivateFileLockBytes(bytes: Buffer): void {
  try { PrivateFileLockSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))); }
  catch { throw new Error("directory-integrity: private lock is malformed"); }
}

export function capturePriorPrivateFileLock(directory: string, name: string): (() => void) | undefined {
  const parent = statDirectory(directory, "private lock parent", CREDENTIAL_DIRECTORY_MODE);
  const path = join(directory, name);
  const file = readPrivateFile(path, { label: "lock", maxBytes: 4_096 });
  if (file === undefined) return undefined;
  assertPrivateFileLockBytes(file.bytes);
  return () => {
    if (!sameDirectory(parent, statDirectory(directory, "private lock parent", CREDENTIAL_DIRECTORY_MODE))) throw new Error("directory-integrity: prior private lock parent changed");
    const current = readPrivateFile(path, { label: "lock", maxBytes: 4_096 });
    if (current === undefined || !sameDirectory(current.identity, file.identity) || !current.bytes.equals(file.bytes)) throw new Error("directory-integrity: prior private lock changed");
    removeExactPath(path, file.identity, false, "directory-integrity: prior private lock changed");
    fsyncPath(directory);
  };
}

export interface PrivateFileLock {
  assertHeld(): void;
}

export class PrivateFileLockUnavailableError extends Error {
  readonly code = "PRIVATE_FILE_LOCK_UNAVAILABLE";
  constructor() { super("private file lock is unavailable"); this.name = "PrivateFileLockUnavailableError"; }
}

export type OperationProof = {
  active: boolean;
  readonly slots: Map<string, unknown>;
  readonly witnesses: Map<string, { assertUnchanged(): void }>;
  readonly locks: Set<PrivateFileLock>;
  readonly release: Array<() => void>;
};
const operationProof = new AsyncLocalStorage<OperationProof>();
export function outermostOperationProof(): OperationProof | undefined {
  const proof = operationProof.getStore();
  return proof?.active === true ? proof : undefined;
}
export function clearOperationProofSlots(): void {
  const proof = outermostOperationProof();
  proof?.slots.clear();
  proof?.witnesses.clear();
}
export function revalidateOperationProof(witnesses = outermostOperationProof()?.witnesses): void {
  const proof = outermostOperationProof();
  if (proof === undefined) return;
  proof.slots.clear();
  for (const lock of proof.locks) lock.assertHeld();
  for (const witness of new Set([...(witnesses?.values() ?? []), ...proof.witnesses.values()])) witness.assertUnchanged();
}
function discardOperationProof(proof: OperationProof): void {
  proof.slots.clear();
  proof.witnesses.clear();
  while (proof.release.length !== 0) {
    const finish = proof.release[0];
    if (finish === undefined) throw new Error("operation-proof-release-missing");
    try { finish(); }
    catch (error) { retainUnprovedSourceOwners(error, { operationProof: proof }); throw error; }
    proof.release.shift();
  }
}
export function withOperationProof<T>(body: () => T): T {
  if (outermostOperationProof() !== undefined) return body();
  const proof: OperationProof = { active: true, slots: new Map(), witnesses: new Map(), locks: new Set(), release: [] };
  let settled = false;
  const finish = (error?: unknown) => {
    if (settled) return;
    settled = true;
    proof.active = false;
    if (hasUnprovedSourceClosure(error)) {
      proof.slots.clear();
      proof.witnesses.clear();
      retainUnprovedSourceOwners(error, { operationProof: proof });
      return;
    }
    try { discardOperationProof(proof); }
    catch (cleanup) {
      if (error !== undefined) throw new AggregateError([error, cleanup], "operation and proof cleanup failed", { cause: cleanup });
      throw cleanup;
    }
  };
  try {
    const result = operationProof.run(proof, body);
    if (result instanceof Promise) return result.then((value: Awaited<T>) => { finish(); return value; }, (error: unknown) => { finish(error); throw error; }) as T;
    finish();
    return result;
  } catch (error) {
    finish(error);
    throw error;
  }
}

export function withPrivateFileLock<T>(directory: string, name: string, body: (held: PrivateFileLock) => T): T {
  if (name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.length === 0) {
    throw new Error("directory-integrity: private lock name is invalid");
  }
  const ancestry = new Map<string, DirectoryIdentity>();
  if (!noSymlinkAncestry(directory, ancestry)) throw new Error("directory-integrity: private lock parent is missing");
  const parent = statDirectory(directory, "private lock parent", CREDENTIAL_DIRECTORY_MODE);
  const path = join(directory, name);
  const bytes = Buffer.from(JSON.stringify({ nonce: randomUUID() }));
  const deadline = systemClock.monotonicMs() + 10_000;
  let identity: DirectoryIdentity | undefined;
  let active = true;
  const assertParent = (): void => {
    if (!noSymlinkAncestry(directory, ancestry)
      || !sameDirectory(parent, statDirectory(directory, "private lock parent", CREDENTIAL_DIRECTORY_MODE))) {
      throw new Error("directory-integrity: private lock parent changed");
    }
  };
  const held: PrivateFileLock = Object.freeze({
    assertHeld(): void {
      if (!active) throw new Error("private lock operation has ended");
      assertParent();
      const file = readPrivateFile(path, { label: "lock", maxBytes: 4_096 });
      if (file === undefined || identity === undefined || !sameDirectory(identity, file.identity) || !file.bytes.equals(bytes)) {
        throw new Error("directory-integrity: private lock changed");
      }
    },
  });
  for (;;) {
    assertParent();
    if (createPrivateLock(path, directory, bytes, () => {
      assertParent();
      const file = readPrivateFile(path, { label: "lock", maxBytes: 4_096 });
      if (file === undefined || !file.bytes.equals(bytes)) return false;
      identity = file.identity;
      return true;
    })) break;
    if (systemClock.monotonicMs() > deadline) throw new PrivateFileLockUnavailableError();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  let outcome: { kind: "value"; value: T } | { kind: "error"; error: unknown };
  return withOperationProof(() => {
    const proof = outermostOperationProof();
    proof?.locks.add(held);
    try { held.assertHeld(); outcome = { kind: "value", value: body(held) }; }
    catch (error) { outcome = { kind: "error", error }; }
    if (outcome.kind === "error" && hasUnprovedSourceClosure(outcome.error)) {
      retainUnprovedSourceOwners(outcome.error, { directory: held }); throw outcome.error;
    }
    proof?.locks.delete(held);
    try {
      held.assertHeld();
      if (identity === undefined) throw new Error("private lock identity is unavailable");
      removeExactPath(path, identity, false, "directory-integrity: private lock changed before release");
      fsyncPath(directory);
    } catch (error) {
      if (outcome.kind === "error") throw new AggregateError([outcome.error, error], "operation and private lock release failed", { cause: error });
      throw error;
    } finally { active = false; }
    if (outcome.kind === "error") throw outcome.error;
    return outcome.value;
  });
}

export function unpublishedDraftAbortMembership(root: string) {
  const entries: { path: string; directory: boolean; device: number | string; inode: number | string; size: number; mode: number; modified: number; changed: number }[] = [];
  const visit = (path: string): void => {
    const info = fileStatus(path);
    if (info.isSymbolicLink() || !info.isFile() && !info.isDirectory() || info.isFile() && privateFileNumber(info.nlink) !== 1
      || privatePathRejects(path, info, "group-write")) throw new Error("profile-draft-abort-membership-unsafe");
    entries.push({ path: relative(root, path), directory: info.isDirectory(), ...fileIdentityObservation({ device: info.dev, inode: info.ino }, { preserveSafeNumbers: true }), size: privateFileNumber(info.size),
      mode: privateFileNumber(info.mode), ...fileTimestampMilliseconds(info) });
    if (info.isDirectory()) for (const name of readdirSync(path).sort()) visit(join(path, name));
  };
  visit(root); return entries;
}
