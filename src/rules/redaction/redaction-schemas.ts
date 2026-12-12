import { z } from "zod";
import { JsonValueSchema } from "../validation/canonical-json.js";
import { FingerprintSchema } from "../identity/ids.js";
import {
  DataClassificationSchema,
  EvidenceTransformSchema,
  refineLocalEvidenceTransformPair,
} from "./redaction-policy.js";
export const ClassifiedDiagnosticValueSchema = z.strictObject({
  key: z.string().regex(/^[a-z][A-Za-z0-9]*$/),
  classification: DataClassificationSchema,
  transform: EvidenceTransformSchema,
  value: JsonValueSchema,
}).superRefine(refineLocalEvidenceTransformPair);

const RawValueField = { rawValue: JsonValueSchema.optional() } as const;
const RedactedDropArm = z.strictObject({
  state: z.literal("redacted"),
  classification: DataClassificationSchema,
  transform: z.literal("drop"),
  ...RawValueField,
});
const RedactedDigestArm = z.strictObject({
  state: z.literal("transformed"),
  classification: DataClassificationSchema,
  transform: z.literal("digest"),
  value: FingerprintSchema,
  ...RawValueField,
});
const RedactedLast4Arm = z.strictObject({
  state: z.literal("transformed"),
  classification: DataClassificationSchema,
  transform: z.literal("last4"),
  value: z.string().max(4, "must contain at most four characters"),
  ...RawValueField,
});
const RedactedBasenameArm = z.strictObject({
  state: z.literal("transformed"),
  classification: DataClassificationSchema,
  transform: z.literal("basename"),
  value: z.string(),
  ...RawValueField,
});
const RedactedCountArm = z.strictObject({
  state: z.literal("transformed"),
  classification: DataClassificationSchema,
  transform: z.literal("count"),
  value: z.number().int().nonnegative(),
  ...RawValueField,
});
const RedactedAllowedArm = z.strictObject({
  state: z.literal("allowed"),
  classification: DataClassificationSchema,
  transform: z.literal("allow"),
  value: JsonValueSchema,
  ...RawValueField,
});

export const RedactedValueSchema = z.discriminatedUnion("transform", [
  RedactedDropArm,
  RedactedDigestArm,
  RedactedLast4Arm,
  RedactedBasenameArm,
  RedactedCountArm,
  RedactedAllowedArm,
]).superRefine(refineLocalEvidenceTransformPair);

const KEYED = { key: z.string() } as const;
export const RedactedFieldSchema = z.discriminatedUnion("transform", [
  RedactedDropArm.extend(KEYED),
  RedactedDigestArm.extend(KEYED),
  RedactedLast4Arm.extend(KEYED),
  RedactedBasenameArm.extend(KEYED),
  RedactedCountArm.extend(KEYED),
  RedactedAllowedArm.extend(KEYED),
]).superRefine(refineLocalEvidenceTransformPair);

export const RedactionResultSchema = z.strictObject({
  fields: z.array(RedactedFieldSchema),
  warnings: z.array(z.string()),
});
