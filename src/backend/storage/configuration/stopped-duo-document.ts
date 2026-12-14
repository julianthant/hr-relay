import { FileIdentitySchema } from "../../../models/storage/file-identity.js";
import { CredentialMaintenanceHold } from "./canonical-credential-store.js";
import { z } from "zod";
import { DuoEnrollmentScopeSchema } from "../../../models/config/duo-credential-store.js";

const RevisionSchema = z.number().int().safe().positive();
const CountSchema = z.number().int().min(0).max(0xffff_ffff);
const Base64Schema = z.string().min(4).max(16_384).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u);
const CredentialIdSchema = z.string().min(1).max(2048).regex(/^[A-Za-z0-9_-]+$/u);
const TimestampSchema = z.iso.datetime();

const CredentialFields = {
  credentialId: CredentialIdSchema, scope: DuoEnrollmentScopeSchema,
  privateKeyPkcs8: Base64Schema, publicKeySpki: Base64Schema,
  createdAt: TimestampSchema, highWater: CountSchema,
  authenticator: z.strictObject({ userHandle: z.string().optional(), transport: z.literal("usb"), isResidentCredential: z.boolean() }).optional(),
};
export const StoppedDuoStoredCredentialSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("pending"), ...CredentialFields }),
  z.strictObject({ state: z.literal("ready"), ...CredentialFields, confirmedAt: TimestampSchema }),
]);
export type StoppedDuoStoredCredential = z.infer<typeof StoppedDuoStoredCredentialSchema>;

export const StoppedDuoSignReservationSchema = z.strictObject({
  attemptId: z.uuid(), credentialId: CredentialIdSchema, count: CountSchema,
  reservedAt: TimestampSchema,
});
export type StoppedDuoSignReservation = z.infer<typeof StoppedDuoSignReservationSchema>;

export const StoppedDuoCredentialDocumentSchema = z.strictObject({
  schemaVersion: z.literal(1), installationId: z.uuid(), profileId: z.uuid(), revision: RevisionSchema,
  credentials: z.array(StoppedDuoStoredCredentialSchema).max(1000),
  retired: z.array(z.strictObject({ credentialId: CredentialIdSchema, highWater: CountSchema })).max(100_000),
  reservations: z.array(StoppedDuoSignReservationSchema).max(100_000),
}).superRefine((value, context) => {
  const ids = [...value.credentials, ...value.retired].map(row => row.credentialId);
  if (new Set(ids).size !== ids.length) context.addIssue({ code: "custom", message: "duo-credential-membership-invalid" });
  if (new Set(value.reservations.map(row => row.attemptId)).size !== value.reservations.length) context.addIssue({ code: "custom", message: "duo-attempt-reused" });
  const counts = new Set<string>();
  const previous = new Map<string, number>();
  for (const reservation of value.reservations) {
    const owner = [...value.credentials, ...value.retired].find(row => row.credentialId === reservation.credentialId);
    const key = `${reservation.credentialId}:${String(reservation.count)}`;
    if (owner === undefined || reservation.count === 0 || reservation.count > owner.highWater || counts.has(key)
      || reservation.count <= (previous.get(reservation.credentialId) ?? 0)) context.addIssue({ code: "custom", message: "duo-reservation-lineage-invalid" });
    counts.add(key); previous.set(reservation.credentialId, reservation.count);
  }
  for (const owner of [...value.credentials, ...value.retired]) {
    if (owner.highWater !== (previous.get(owner.credentialId) ?? 0)) context.addIssue({ code: "custom", message: "duo-reservation-head-mismatch" });
  }
  for (const credential of value.credentials) {
    if (invalidEventOrder(credential)) context.addIssue({ code: "custom", message: "duo-credential-event-order-invalid" });
  }
});

function invalidEventOrder(credential: StoppedDuoStoredCredential) {
  return Date.parse(credential.createdAt) < Date.parse(credential.scope.armedAt)
      || Date.parse(credential.createdAt) >= Date.parse(credential.scope.expiresAt)
      || credential.state === "pending" && credential.highWater !== 0
      || credential.state === "ready" && (Date.parse(credential.confirmedAt) < Date.parse(credential.createdAt)
        || Date.parse(credential.confirmedAt) >= Date.parse(credential.scope.expiresAt));
}

export type StoppedDuoCredentialDocument = z.infer<typeof StoppedDuoCredentialDocumentSchema>;

export const PhysicalWitnessSchema = FileIdentitySchema.extend({ digest: z.string().regex(/^[0-9a-f]{64}$/u) });
export const StoppedDuoContinuityRowSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("never-initialized"), profileId: z.uuid(), revision: z.literal(0) }),
  z.strictObject({ state: z.literal("registered"), profileId: z.uuid(), revision: RevisionSchema, document: PhysicalWitnessSchema }),
  z.strictObject({ state: z.literal("erased"), profileId: z.uuid(), revision: RevisionSchema, document: PhysicalWitnessSchema }),
]);
export type StoppedDuoContinuityRow = z.infer<typeof StoppedDuoContinuityRowSchema>;
export const StoppedDuoDocumentEnvelopeSchema = z.strictObject({
  schemaVersion: z.literal(1), purpose: z.literal("relay:duo-credential:v1"), algorithm: z.literal("aes-256-gcm"),
  installationId: z.uuid(), profileId: z.uuid(), keyId: z.uuid(), revision: RevisionSchema,
  nonce: z.string().length(16).regex(/^[A-Za-z0-9+/]{16}$/u),
  tag: z.string().length(24).regex(/^[A-Za-z0-9+/]{22}==$/u), ciphertext: z.string().min(4).max(Math.ceil(16 * 1024 * 1024 / 3) * 4).regex(/^[A-Za-z0-9+/]+={0,2}$/u),
});

export function stoppedDuoConversionRecord(binding: Readonly<{ installationId: string; profileId: string }>,
  input: StoppedDuoContinuityRow, source: unknown) {
  const row = StoppedDuoContinuityRowSchema.parse(input);
  if (row.profileId !== binding.profileId) throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_UNSUPPORTED");
  if (row.state === "never-initialized") {
    if (source !== undefined) throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_UNSUPPORTED");
    return { record: { revision: 0, value: null }, retired: [] as string[] };
  }
  const document = StoppedDuoCredentialDocumentSchema.parse(source);
  if (document.installationId !== binding.installationId || document.profileId !== binding.profileId || document.revision !== row.revision
    || row.state === "erased" && document.credentials.length !== 0) throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_UNSUPPORTED");
  if (document.credentials.length !== 0) throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_COUNTER_UNPROVED");
  return { record: { revision: document.revision, value: { credentials: [] } }, retired: document.retired.map(credential => credential.credentialId) };
}
