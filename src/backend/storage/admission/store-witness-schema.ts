import { z } from "zod";

export const digest = z.string().regex(/^[0-9a-f]{64}$/u);
export const StoreWitnessSchema = z.strictObject({
  version: z.union([z.literal(1), z.literal(2)]), installationId: z.uuid(), profileId: z.uuid(), sourceDatabaseIdentity: digest,
  schemaVersion: z.number().int().positive(), generation: z.number().int().nonnegative(),
  epoch: z.uuid(), publication: z.uuid(), fences: digest,
});
export const LostStoreSchema = z.strictObject({
  witness: StoreWitnessSchema,
  file: z.strictObject({ sha256: z.string().regex(/^[0-9a-f]{64}$/u), byteSize: z.number().int().nonnegative() }).nullable(),
});
export type StoreWitness = z.infer<typeof StoreWitnessSchema>;
const UpgradeSource = z.strictObject({ schemaVersion: StoreWitnessSchema.shape.schemaVersion, generation: StoreWitnessSchema.shape.generation, fingerprint: digest });
export type UpgradeSource = z.infer<typeof UpgradeSource>;
export const Pin = z.strictObject({
  current: StoreWitnessSchema.nullable(), pending: StoreWitnessSchema.optional(), replaced: StoreWitnessSchema.optional(),
  upgrade: UpgradeSource.optional(),
});
export type Head = z.infer<typeof Pin>;
