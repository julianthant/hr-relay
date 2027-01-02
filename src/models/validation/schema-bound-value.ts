import { ProtectedInputBindingsSchema, EvidenceProtectedInputBindingsSchema } from "../write-safety/protected-input.js";
import { z } from "zod";
import { JsonValueSchema, canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { FingerprintSchema, type Fingerprint } from "../../rules/identity/ids.js";
import { sha256Hex } from "../../rules/validation/sha256.js";

export const SchemaBoundCanonicalValueSchema = z.strictObject({
  schemaHash: FingerprintSchema,
  value: JsonValueSchema,
  protectedBindings: ProtectedInputBindingsSchema.optional(),
});

export const SchemaBoundEvidenceValueSchema = SchemaBoundCanonicalValueSchema.extend({ protectedBindings: EvidenceProtectedInputBindingsSchema.optional() });

export function schemaBoundValueSchema<ValueSchema extends z.ZodType>(
  valueSchema: ValueSchema,
  schemaHash: Fingerprint,
) {
  return z.strictObject({
    schemaHash: z.literal(schemaHash),
    value: valueSchema,
  });
}

const SCHEMA_HASHES = { input: new WeakMap<z.ZodType, Fingerprint>(), output: new WeakMap<z.ZodType, Fingerprint>() };

export function deriveSchemaHash(schema: z.ZodType, io: "input" | "output"): Fingerprint {
  const known = SCHEMA_HASHES[io].get(schema);
  if (known !== undefined) return known;
  const projection = z.toJSONSchema(schema, { io, unrepresentable: "any", cycles: "ref" });
  const hash = FingerprintSchema.parse(sha256Hex(
    `hrauto:schema-identity:v1\0${io}\0${canonicalJsonStringify(projection)}`,
  ));
  SCHEMA_HASHES[io].set(schema, hash);
  return hash;
}

export type SchemaBoundCanonicalValue = z.infer<typeof SchemaBoundCanonicalValueSchema>;
