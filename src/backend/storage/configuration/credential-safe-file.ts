import { randomUUID } from "node:crypto";
import { sameDirectory, fileStatus, descriptorStatus, type DirectoryIdentity } from "../file-identity.js";
import { systemClock } from "../../../rules/time/clock.js";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners, retainAuthoritySourceClosure } from "../source-closure.js";
import { fsyncPath, privatePathRejects, syncPrivateDescriptor } from "../private-path.js";
import { closeSync, constants, openSync, writeFileSync, type Stats, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CREDENTIAL_DIRECTORY_MODE, errorCode, noSymlinkAncestry, statDirectory, removeExactPath } from "./credential-directories.js";
import { readPrivateFile } from "./credential-file-read.js";
import { type PrivateFileLock, PrivateFileLockUnavailableError, outermostOperationProof, withOperationProof } from "./credential-operation-proof.js";

export { sameDirectory, privateFileNumber, numericFileIdentity, fileIdentityObservation, type DirectoryIdentity } from "../file-identity.js";
export * from "./credential-directories.js";
export * from "./credential-file-read.js";
export * from "./credential-operation-proof.js";
const CREDENTIAL_FILE_MODE = 0o600;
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

function preparePrivateLock(path: string, descriptor: number, bytes: Uint8Array, witness: boolean) {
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
    syncPrivateDescriptor(descriptor, witness ? "full" : undefined);
  } catch (error) {
    preparationError = error instanceof Error
      ? new Error("credential store lock could not be made durable", { cause: error })
      : new Error("credential store lock could not be made durable");
  }
  try { closeSync(descriptor); }
  catch (error) { throw retainAuthoritySourceClosure(preparationError === undefined ? [error] : [preparationError, error],
    { descriptor: { descriptor, identity: createdStatus } }); }

  return { createdIdentity, preparationError };
}

export function createPrivateLock(path: string, credentialDirectory: string, bytes: Uint8Array, verify: () => boolean): boolean {
  return createLock(path, credentialDirectory, bytes, { verify, witness: false });
}

function createLock(path: string, credentialDirectory: string, bytes: Uint8Array, { verify, witness }: { verify: () => boolean; witness: boolean }): boolean {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      CREDENTIAL_FILE_MODE,
    );
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw new Error("credential store lock could not be created", { cause: error });
  }
  if (descriptor === undefined) return false;
  const { createdIdentity, preparationError } = preparePrivateLock(path, descriptor, bytes, witness);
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
    fsyncPath(credentialDirectory, witness ? "barrier" : undefined);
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

export function capturePriorPrivateFileLock(directory: string, name: string, expectedNonce?: string): (() => void) | undefined {
  const parent = statDirectory(directory, "private lock parent", CREDENTIAL_DIRECTORY_MODE);
  const path = join(directory, name);
  const file = readPrivateFile(path, { label: "lock", maxBytes: 4_096 });
  if (file === undefined) return undefined;
  assertPrivateFileLockBytes(file.bytes);
  if (expectedNonce !== undefined && !file.bytes.equals(Buffer.from(JSON.stringify({ nonce: expectedNonce })))) {
    throw new Error("directory-integrity: prior private lock owner changed");
  }
  return () => {
    if (!sameDirectory(parent, statDirectory(directory, "private lock parent", CREDENTIAL_DIRECTORY_MODE))) throw new Error("directory-integrity: prior private lock parent changed");
    const current = readPrivateFile(path, { label: "lock", maxBytes: 4_096 });
    if (current === undefined || !sameDirectory(current.identity, file.identity) || !current.bytes.equals(file.bytes)) throw new Error("directory-integrity: prior private lock changed");
    removeExactPath(path, file.identity, false, "directory-integrity: prior private lock changed");
    fsyncPath(directory);
  };
}

function acquirePrivateFileLock(directory: string, name: string, witness: boolean, nonce: string = randomUUID()) {
  if (name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.length === 0) {
    throw new Error("directory-integrity: private lock name is invalid");
  }
  const ancestry = new Map<string, DirectoryIdentity>();
  if (!noSymlinkAncestry(directory, ancestry)) throw new Error("directory-integrity: private lock parent is missing");
  const parent = statDirectory(directory, "private lock parent", CREDENTIAL_DIRECTORY_MODE);
  const path = join(directory, name);
  const bytes = Buffer.from(JSON.stringify({ nonce }));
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
    if (createLock(path, directory, bytes, { witness, verify: () => {
      assertParent();
      const file = readPrivateFile(path, { label: "lock", maxBytes: 4_096 });
      if (file === undefined || !file.bytes.equals(bytes)) return false;
      identity = file.identity;
      return true;
    } })) break;
    if (systemClock.monotonicMs() > deadline) throw new PrivateFileLockUnavailableError();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  return { held, path, identity, deactivate: () => { active = false; } };
}

export function withPrivateFileLock<T>(directory: string, name: string, body: (held: PrivateFileLock) => T, purpose?: "witness" | { admissionNonce: string }): T {
  const { held, path, identity, deactivate } = acquirePrivateFileLock(directory, name, purpose === "witness",
    typeof purpose === "object" ? purpose.admissionNonce : undefined);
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
      fsyncPath(directory, purpose === "witness" ? "barrier" : undefined);
    } catch (error) {
      if (outcome.kind === "error") throw new AggregateError([outcome.error, error], "operation and private lock release failed", { cause: error });
      throw error;
    } finally { deactivate(); }
    if (outcome.kind === "error") throw outcome.error;
    return outcome.value;
  });
}
