import { createHash } from "node:crypto";
import { privateFileNumber, fileStatus, descriptorStatus, fileModified, fileChanged, type DirectoryIdentity } from "../file-identity.js";
import { retainAuthoritySourceClosure } from "../source-closure.js";
import { privatePathRejects } from "../private-path.js";
import { errorCode } from "./credential-directories.js";
import { closeSync, constants, openSync, readFileSync, readSync, type Stats, type BigIntStats } from "node:fs";

export class PrivateFileReadTransitionError extends Error {
  constructor(message: string) { super(message); this.name = "PrivateFileReadTransitionError"; }
}

function equalByteCount(byteLength: number, size: number | bigint): boolean {
  return typeof size === "bigint" ? BigInt(byteLength) === size : byteLength === size;
}

interface PrivateFileOptions {
  readonly label: "protected.json" | "lock" | "nonce lock" | "ChatGPT" | "Duo credential" | "erasure journal" | "authority database" | "managed data" | "launcher";
  readonly maxBytes: number;
  readonly allowedLinkCounts?: readonly number[];
  readonly privacy?: "owner";
  readonly publication?: "pending-shutdown-marker";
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

type FileStat = Stats | BigIntStats;

function readPolicy({ label, maxBytes, allowedLinkCounts = [1], privacy, publication }: PrivateFileOptions) {
  const ordinary = label === "authority database" || label === "managed data";
  const nonce = label === "nonce lock", lock = label === "lock" || nonce;
  const record = lock || ordinary || ["protected.json", "ChatGPT", "Duo credential", "erasure journal", "launcher"].includes(label);
  const rule: "owner" | "group-write" | "file-0600" = privacy ?? (ordinary ? "group-write" : "file-0600");
  const unavailable = lock ? "directory-integrity: credential lock is unavailable" : `credential store ${label} is unavailable`;
  const invalid = lock ? "directory-integrity: credential lock permissions or identity are invalid" : `directory-integrity: ${label} permissions or identity are invalid`;
  const moved = lock ? "directory-integrity: credential lock moved while it was read" : `directory-integrity: ${label} moved while it was read`;
  return { label, maxBytes, allowedLinkCounts, lock, nonce, record, rule, invalid, unavailable, moved, publication } as const;
}

function openPrivateSource(path: string, policy: ReturnType<typeof readPolicy>) {
  const { unavailable, invalid, allowedLinkCounts, lock, record, rule } = policy;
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
    if (policy.publication !== undefined && errorCode(error) === "ENOENT" && privateNameRetired(path, policy, pathStatus)) {
      throw new PrivateFileReadTransitionError(policy.moved);
    }
    throw new Error(unavailable, { cause: error });
  }
  return { descriptor, pathStatus };
}

function descriptorUnchanged(before: FileStat, after: FileStat) {
    return before.dev === after.dev && before.ino === after.ino && before.size === after.size
      && before.mode === after.mode && before.uid === after.uid && fileModified(before) === fileModified(after)
      && (before.nlink === after.nlink || (after.nlink === 0 || after.nlink === 0n))
      && (fileChanged(before) === fileChanged(after) || (after.nlink === 0 || after.nlink === 0n));
}

function sameMetadata(before: FileStat, after: FileStat) {
  return before.mode === after.mode && before.uid === after.uid && before.nlink === after.nlink;
}

function privateNameRetired(path: string, policy: ReturnType<typeof readPolicy>, initial: FileStat): boolean {
  const live = fileStatus(path, true);
  return live === undefined || (!sameNode(live, initial) && live.isFile() && !live.isSymbolicLink()
    && sameMetadata(initial, live) && !privatePathRejects(path, live, policy.rule) && live.size <= policy.maxBytes);
}

function retiredDescriptor(initial: FileStat, opened: FileStat): boolean {
  return opened.isFile() && privateFileNumber(opened.nlink) === 0 && descriptorUnchanged(initial, opened);
}

function checkDescriptor(path: string, policy: ReturnType<typeof readPolicy>, initial: FileStat, opened: FileStat): void {
  const { label, maxBytes, allowedLinkCounts, lock, rule, invalid } = policy;
  if (policy.publication !== undefined && retiredDescriptor(initial, opened) && privateNameRetired(path, policy, initial)) {
    throw new PrivateFileReadTransitionError(policy.moved);
  }
  if (!opened.isFile() || !allowedLinkCounts.includes(privateFileNumber(opened.nlink)) || privatePathRejects(path, opened, rule)
    || (lock && opened.size > maxBytes)) throw new Error(invalid);
  if (opened.size > maxBytes) throw new Error(`document-too-large: credential store ${label} exceeds its private bound`);
}

function checkedLiveStatus(path: string, policy: ReturnType<typeof readPolicy>, descriptor: number,
  { pathStatus, before, byteLength }: { pathStatus: FileStat; before: FileStat; byteLength: number }): FileStat {
  if (policy.publication === undefined) return fileStatus(path);
  const live = fileStatus(path, true);
  if (live !== undefined) return live;
  if (descriptorUnchanged(pathStatus, before) && equalByteCount(byteLength, before.size)
    && retiredDescriptor(before, descriptorStatus(descriptor))) throw new PrivateFileReadTransitionError(policy.moved);
  throw new Error(policy.moved);
}

function checkReadIdentity(path: string, policy: ReturnType<typeof readPolicy>, byteLength: number,
  { before, after, live, pathStatus }: { before: FileStat; after: FileStat; live: FileStat; pathStatus: FileStat }) {
  const { maxBytes, allowedLinkCounts, nonce, record, rule, moved } = policy;
  const completeRead = equalByteCount(byteLength, before.size);
  const identityChanged = !sameNode(pathStatus, before) || !sameNode(live, before);
  const descriptorStable = descriptorUnchanged(before, after);
  const liveSafe = live.isFile() && !live.isSymbolicLink() && allowedLinkCounts.includes(privateFileNumber(live.nlink))
    && !privatePathRejects(path, live, rule) && live.size <= maxBytes;
  const liveMetadataStable = !record || sameMetadata(before, live);
  if (identityChanged && descriptorStable && completeRead && liveSafe && liveMetadataStable) {
    throw new PrivateFileReadTransitionError(moved);
  }
  checkReadTransition({ nonce, maxBytes, moved, identityChanged, completeRead, liveSafe, liveMetadataStable, byteLength }, before, after, live);
}

function checkReadTransition(check: { nonce: boolean; maxBytes: number; moved: string; identityChanged: boolean;
  completeRead: boolean; liveSafe: boolean; liveMetadataStable: boolean; byteLength: number }, before: FileStat, after: FileStat, live: FileStat) {
  const { nonce, maxBytes, moved, identityChanged, completeRead, liveSafe, liveMetadataStable, byteLength } = check;
  const contentChanged = contentDiffers(before, after);
  const sameFile = sameFileMetadata(before, after);
  if (nonce && contentChanged && !identityChanged && sameFile && liveSafe && liveMetadataStable && after.size <= maxBytes && byteLength <= maxBytes) {
    throw new PrivateFileReadTransitionError(moved);
  }
  if (!sameFile || contentChanged || !sameNode(live, before) || !completeRead || !liveMetadataStable) throw new Error(moved);
}

function sameNode(a: FileStat, b: FileStat) { return a.dev === b.dev && a.ino === b.ino; }
function sameFileMetadata(a: FileStat, b: FileStat) { return sameNode(a, b) && sameMetadata(a, b); }
function contentDiffers(before: FileStat, after: FileStat) {
  return before.size !== after.size || fileModified(before) !== fileModified(after) || fileChanged(before) !== fileChanged(after);
}

function readCheckedPrivateFile<Result extends { byteLength: number }>(path: string, options: PrivateFileOptions,
  read: (descriptor: number, size: number | bigint) => Result): (Omit<Result, "byteLength"> & { identity: DirectoryIdentity; stat: Stats | BigIntStats }) | undefined {
  const policy = readPolicy(options);
  const source = openPrivateSource(path, policy);
  if (source === undefined) return undefined;
  const { descriptor, pathStatus } = source;
  let descriptorIdentity = pathStatus;
  let result: (Omit<Result, "byteLength"> & { identity: DirectoryIdentity; stat: Stats | BigIntStats }) | undefined;
  let primary: { error: unknown } | undefined;
  try {
    const before = descriptorStatus(descriptor); descriptorIdentity = before;
    checkDescriptor(path, policy, pathStatus, before);
    const { byteLength, ...content } = read(descriptor, before.size);
    const after = descriptorStatus(descriptor), live = checkedLiveStatus(path, policy, descriptor, { pathStatus, before, byteLength });
    checkReadIdentity(path, policy, byteLength, { before, after, live, pathStatus });
    result = { ...content, stat: after, identity: { device: before.dev, inode: before.ino } };
  } catch (error) { primary = { error }; }
  try { closeSync(descriptor); }
  catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error],
    { descriptor: { descriptor, identity: descriptorIdentity } }); }
  if (primary !== undefined) throw primary.error;
  return result;
}
