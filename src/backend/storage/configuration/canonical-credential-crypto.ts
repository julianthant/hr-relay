import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { DuoCredentialRecordSchema, DuoKeyChangeReceiptSchema } from "../../../models/config/duo-credential-store.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { credentialKeyCustody } from "./credential-key-custody.js";
import { Binding, NativeKey, ActiveHeadBody, Frame, PlainFrame, type Head } from "./canonical-credential-format.js";
import { type CanonicalCredentialKind, type CanonicalCredentialRecord, CanonicalCredentialError } from "./canonical-credential-errors.js";

const StoppedPlatformDuoRecordSchema = z.strictObject({ credentials: z.array(z.looseObject({ credentialId: z.string().min(1),
  authenticator: z.looseObject({ transport: z.enum(["internal", "usb"]) }).optional() })).max(1000),
  keyChanges: z.array(DuoKeyChangeReceiptSchema).optional() });
export function readStoredDuoRecord(value: unknown): Readonly<{ record: z.infer<typeof DuoCredentialRecordSchema>; platformIds: readonly string[] }> {
  const prior = StoppedPlatformDuoRecordSchema.parse(value);
  const record = DuoCredentialRecordSchema.parse({ ...prior, credentials: prior.credentials.map(row => row.authenticator?.transport === "internal"
    ? { ...row, authenticator: { ...row.authenticator, transport: "usb" } } : row) });
  return { record, platformIds: prior.credentials.filter(row => row.authenticator?.transport === "internal").map(row => row.credentialId) };
}
export const encode = (value: unknown) => Buffer.from(canonicalJsonStringify(value), "utf8");
export const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const duoSettingsKeyId = (credentialId: string): string => digest(Buffer.from(credentialId));
export function parse(bytes: Uint8Array): unknown { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown; }
export function increment(value: number): number {
  if (!Number.isSafeInteger(value + 1)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  return value + 1;
}
export function assertHeadKeyBinding(head: z.infer<typeof Binding> & { key: z.infer<typeof NativeKey> }): void {
  if (head.key.installationId !== head.installationId || head.key.profileId !== head.profileId) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
}
export function keyBytes(head: Head): Buffer {
  assertHeadKeyBinding(head);
  return Buffer.from(credentialKeyCustody.read(head.key).key, "base64");
}
export function headMac(body: z.infer<typeof ActiveHeadBody>, key: Buffer): string {
  return createHmac("sha256", key).update("relay:canonical-credential-head:v1\0").update(encode(body)).digest("hex");
}
export function authenticateHead(head: Head): Buffer { return authenticateHeadBody(head, keyBytes(head)); }
export function authenticateHeadBody(head: Head, key: Buffer): Buffer {
  const { mac: _mac, ...input } = head;
  const body = ActiveHeadBody.parse(input);
  if (head.key.installationId !== head.installationId || head.key.profileId !== head.profileId
    || !timingSafeEqual(Buffer.from(head.mac, "hex"), Buffer.from(headMac(body, key), "hex"))) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  if (new Set(head.counters.map(counter => counter.credentialId)).size !== head.counters.length
    || new Set(head.retired).size !== head.retired.length) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  if (head.duoRemoval !== undefined && (!head.retired.includes(head.duoRemoval.credentialId)
    || head.duoRemoval.receipt.keyId !== duoSettingsKeyId(head.duoRemoval.credentialId))) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  for (const counter of head.counters) if (head.retired.includes(counter.credentialId)
    || new Set(counter.requests.map(request => request.requestId)).size !== counter.requests.length
    || counter.requests.some(request => request.count > counter.count)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  return key;
}
export function seal(head: Head, key: Buffer, kind: CanonicalCredentialKind, record: CanonicalCredentialRecord): Buffer {
  const nonce = randomBytes(12), metadata = { schemaVersion: 1 as const, kind, installationId: head.installationId,
    profileId: head.profileId, generation: head.generation, keyId: head.key.keyId, revision: record.revision, nonce: nonce.toString("base64") };
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(encode(metadata));
  const plaintext = encode(record);
  if (plaintext.byteLength > 16 * 1024 * 1024) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return encode(Frame.parse({ ...metadata, tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") }));
}
export function open(head: Head, key: Buffer, kind: CanonicalCredentialKind, bytes: Buffer): CanonicalCredentialRecord | undefined {
  const frame = Frame.parse(parse(bytes));
  if (frame.installationId !== head.installationId || frame.profileId !== head.profileId || frame.generation !== head.generation
    || frame.keyId !== head.key.keyId || frame.kind !== kind) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  const { ciphertext, tag, ...metadata } = frame;
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(frame.nonce, "base64"));
  decipher.setAAD(encode(metadata)); decipher.setAuthTag(Buffer.from(tag, "base64"));
  const record = PlainFrame.parse(parse(Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64")), decipher.final()])));
  if (record.revision !== frame.revision) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  if (record.value === null) {
    if (record.revision !== 0) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    return undefined;
  }
  if (record.revision === 0) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  return deepFreeze(record);
}
