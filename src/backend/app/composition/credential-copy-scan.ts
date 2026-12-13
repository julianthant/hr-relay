import { descriptorStatus, sameDirectory, privateFileNumber } from "../../storage/file-identity.js";
import { type StoppedCredentialCopyInspection } from "../../storage/configuration/credential-conversion.js";
import { retainAuthoritySourceClosure } from "../../storage/source-closure.js";
import { inventoryFileIdentity } from "../../storage/maintenance/profile-inventory.js";
import { readLocalDebugLog } from "../../storage/events/local-debug-log.js";
import { createHash } from "node:crypto";
import { closeSync, constants, openSync, readSync, type BigIntStats, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { DuoCredentialFileSchema } from "../../../models/config/duo-credential.js";

export function credentialSearchBytes(capturedSecrets: readonly string[]): readonly Buffer[] {
  return capturedSecrets.flatMap(value => {
    const littleEndian = Buffer.from(value, "utf16le");
    return [Buffer.from(value, "utf8"), littleEndian, Buffer.from(littleEndian).swap16()];
  });
}

export function containsCredentialValue(value: unknown, secrets: readonly string[]): boolean {
  if (typeof value === "string") return secrets.some(secret => secret.length > 0 && value.includes(secret));
  if (value instanceof Uint8Array) return secrets.some(secret => secret.length > 0 && Buffer.from(value.buffer, value.byteOffset, value.byteLength).includes(secret));
  if (Array.isArray(value)) return value.some(member => containsCredentialValue(member, secrets));
  if (typeof value === "object" && value !== null) return Object.entries(value).some(([key, member]) =>
    containsCredentialValue(key, secrets) || containsCredentialValue(typeof member === "string" && key.endsWith("Json") ? JSON.parse(member) : member, secrets));
  return false;
}

function withProfileCredentialCopy<T>(path: string, before: ReturnType<typeof inventoryFileIdentity>, read: (descriptor: number, identity: Stats | BigIntStats) => T): T {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let identity: Stats | BigIntStats | undefined;
  let result: { value: T } | undefined, primary: { error: unknown } | undefined;
  try {
    identity = descriptorStatus(descriptor);
    if (!sameDirectory({ device: identity.dev, inode: identity.ino }, before) || privateFileNumber(identity.size) !== before.size) throw new Error('credential-copy-source-changed');
    result = { value: read(descriptor, identity) };
  }
  catch (error) { primary = { error }; }
  try { closeSync(descriptor); }
  catch (error) {
    throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], {
      descriptor: { descriptor, identity: { path, before, opened: identity } },
    });
  }
  if (primary !== undefined) throw primary.error;
  if (result === undefined) throw new Error('profile-credential-copy-read-unproved');
  return result.value;
}

export function scanProfileCredentialCopy(path: string, capturedSecrets: readonly string[], privateKeyScan?: Readonly<{ containsKey(value: unknown): boolean; keyScanOverlap: number }>): { digest: string; containsSecret: boolean } {
  const secrets = credentialSearchBytes(capturedSecrets);
  const before = inventoryFileIdentity(path);
  return withProfileCredentialCopy(path, before, (fd, opened) => {
    if (!sameDirectory({ device: opened.dev, inode: opened.ino }, before) || privateFileNumber(opened.size) !== before.size) throw new Error("profile-inventory-file-changed");
    const digest = createHash("sha256"), chunk = Buffer.alloc(64 * 1024);
    const overlap = Math.max(privateKeyScan?.keyScanOverlap ?? 0, ...secrets.map(secret => secret.length - 1));
    if (overlap > 128 * 1024) throw new Error("profile-inventory-secret-size-invalid");
    let tail = Buffer.alloc(0), containsSecret = false, count = 0;
    for (;;) {
      const size = readSync(fd, chunk, 0, chunk.length, null);
      if (size === 0) break;
      count += size;
      const bytes = chunk.subarray(0, size);
      digest.update(bytes);
      const scan = Buffer.concat([tail, bytes]);
      containsSecret ||= secrets.some(secret => secret.length > 0 && scan.includes(secret)) || privateKeyScan?.containsKey(scan) === true;
      tail = Buffer.from(scan.subarray(Math.max(0, scan.length - overlap)));
    }
    if (count !== before.size || canonicalJsonStringify(before) !== canonicalJsonStringify(inventoryFileIdentity(path))) throw new Error("profile-inventory-file-changed");
    return { digest: digest.digest("hex"), containsSecret };
  });
}



function readDocumentBytes(path: string, root: string, bootLog: boolean) {
  return withProfileCredentialCopy(path, inventoryFileIdentity(path), (descriptor, info) => {
    const limit = bootLog ? 5 * 1024 * 1024
      : dirname(path) === join(root, "credentials") ? Math.ceil(16 * 1024 * 1024 / 3) * 4 + 4096 : 16 * 1024 * 1024;
    if (!info.isFile() || info.size > limit) throw new Error("profile-inventory-copy-size-invalid");
    const bytes = Buffer.alloc(privateFileNumber(info.size) + 1);
    let count = 0;
    while (count < bytes.length) {
      const size = readSync(descriptor, bytes, count, bytes.length - count, count);
      if (size === 0) break;
      count += size;
    }
    if (count !== privateFileNumber(info.size)) throw new Error("profile-inventory-copy-changed");
    return bytes.subarray(0, count);
  });
}

export function inspectCredentialDocument(path: string, root: string, fields: StoppedCredentialCopyInspection,
  scan: { digest: string; containsSecret: boolean; retainedEngine: boolean }) {
  const bootLog = path === join(root, "logs", "boot.jsonl");
  if (bootLog && readLocalDebugLog(root).state !== "present") throw new Error("profile-inventory-log-unavailable");
  const bytes = readDocumentBytes(path, root, bootLog);
  if (createHash("sha256").update(bytes).digest("hex") !== scan.digest) throw new Error("profile-inventory-copy-changed");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const documents: unknown[] = bootLog ? text.trimEnd().split("\n").map(line => JSON.parse(line) as unknown) : [JSON.parse(text) as unknown];
  if (scan.retainedEngine) DuoCredentialFileSchema.parse(documents[0]);
  else if (documents.some(value => value === null || typeof value !== "object" || Array.isArray(value))) throw new Error("profile-inventory-json-unsupported");
  if (documents.some(value => typeof value === "object" && value !== null && "schemaVersion" in value && value.schemaVersion === 4)) {
    const inspected = fields.inspectEncrypted(path);
    scan.containsSecret ||= inspected.containsUcsd || inspected.containsCaptured;
  }
  scan.containsSecret ||= documents.some(value => containsCredentialValue(value, fields.capturedSecrets) || fields.containsKey(value));
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"/gu)) {
    if (containsCredentialValue(JSON.parse(token[0]) as unknown, fields.capturedSecrets) || fields.containsKey(JSON.parse(token[0]) as unknown)) scan.containsSecret = true;
  }
}
