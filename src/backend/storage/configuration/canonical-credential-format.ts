import { FileIdentitySchema } from "../../../models/storage/file-identity.js";
import { z } from "zod";
import { DuoKeyChangeReceiptSchema } from "../../../models/config/duo-credential-store.js";

const Revision = z.number().int().safe().nonnegative();
export const Digest = z.string().regex(/^[a-f0-9]{64}$/u);
export const CredentialKind = z.enum(["protected", "duo", "chatgpt"]);
const PublicationFile = FileIdentitySchema.extend({ digest: Digest });
export const CanonicalCredentialPublicationSourceSchema = z.strictObject({ head: PublicationFile,
  files: z.array(PublicationFile.extend({ kind: CredentialKind })).length(3) });
export type CanonicalCredentialPublicationSource = z.infer<typeof CanonicalCredentialPublicationSourceSchema>;
export const Binding = z.strictObject({ installationId: z.uuid(), profileId: z.uuid() });
export const NativeKey = Binding.extend({ schemaVersion: z.literal(2), keyId: z.uuid(), keyDigest: Digest });
export const Counter = z.strictObject({ credentialId: z.string().min(1), publicKeySpki: z.string().min(1),
  count: z.number().int().min(0).max(0xffff_ffff),
  lastUsedAt: z.iso.datetime().optional(),
  requests: z.array(z.strictObject({ requestId: z.string().min(1), count: z.number().int().min(1).max(0xffff_ffff) })).max(100_000) });
export const ActiveHeadBody = Binding.extend({ schemaVersion: z.literal(1), state: z.literal("active"),
  generation: z.number().int().safe().positive(), revision: Revision, key: NativeKey,
  counters: z.array(Counter).max(1000), retired: z.array(z.string().min(1)).max(100_000),
  duoRemoval: z.strictObject({ credentialId: z.string().min(1), receipt: DuoKeyChangeReceiptSchema.extend({ kind: z.literal("remove") }),
    nextDigest: Digest }).optional() });
export const ActiveHead = ActiveHeadBody.extend({ mac: Digest });
export const ErasedHeadBody = Binding.extend({ schemaVersion: z.literal(1), state: z.literal("erased"),
  generation: z.number().int().safe().positive(), operationId: z.uuid(), key: NativeKey,
  counters: z.array(Counter).max(1000), retired: z.array(z.string().min(1)).max(100_000) });
export const ErasedHead = ErasedHeadBody.extend({ planDigest: Digest });
export const CanonicalCredentialHeadSchema = z.discriminatedUnion("state", [ActiveHead, ErasedHead]);
export const Frame = Binding.extend({ schemaVersion: z.literal(1), kind: CredentialKind,
  generation: z.number().int().safe().positive(), keyId: z.uuid(), revision: Revision,
  nonce: z.string().regex(/^[A-Za-z0-9+/]{16}$/u), tag: z.string().regex(/^[A-Za-z0-9+/]{22}==$/u),
  ciphertext: z.string().min(4).max(24 * 1024 * 1024).regex(/^[A-Za-z0-9+/]+={0,2}$/u) });
export const PlainFrame = z.strictObject({ revision: Revision, value: z.unknown() });
export type Head = z.infer<typeof ActiveHead>;
export type CanonicalCredentialHead = z.infer<typeof CanonicalCredentialHeadSchema>;
export const maxBytes = 25 * 1024 * 1024;
