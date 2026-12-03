import { z } from "zod";
import { SchemaBoundCanonicalValueSchema } from "../../../models/validation/schema-bound-value.js";
import { FingerprintSchema, GateIdSchema, PositiveIntSchema, RunIdSchema } from "../../identity/ids.js";
import { CommandEnvelopeFields } from "./envelope.js";

export const GateCommandRequestSchema = z.strictObject({
  ...CommandEnvelopeFields,
  family: z.literal("gate"),
  type: z.literal("resolve-gate"),
  target: z.strictObject({ runId: RunIdSchema, gateId: GateIdSchema, expectedVersion: PositiveIntSchema }),
  payload: z.strictObject({ result: SchemaBoundCanonicalValueSchema,
    ocrApproval: z.strictObject({ expectedRevision: PositiveIntSchema, reviewDigest: FingerprintSchema,
      selectedRecordIds: z.array(z.string().min(1)).min(1, "Select at least one record to approve.") }).optional() }),
});

/** The dashboard's identity-review answer: opaque refs the server served; ingress resolves them to a `resolve-gate` before the kernel. */
export const IdentityGateAnswerRequestSchema = z.strictObject({
  ...CommandEnvelopeFields,
  family: z.literal("gate"),
  type: z.literal("answer-identity-gate"),
  target: GateCommandRequestSchema.shape.target,
  payload: z.union([
    z.strictObject({ decision: z.literal("approved"), gateRef: z.uuid(), optionRef: z.uuid() }),
    z.strictObject({ decision: z.literal("rejected"), gateRef: z.uuid() }),
  ]),
});
export type IdentityGateAnswerRequest = z.infer<typeof IdentityGateAnswerRequestSchema>;

/** The dashboard's answer to a served gate-arm decision: ingress composes the gate result from the run's own evidence. */
export const GateArmAnswerRequestSchema = z.strictObject({
  ...CommandEnvelopeFields,
  family: z.literal("gate"),
  type: z.literal("answer-gate-arm"),
  target: GateCommandRequestSchema.shape.target,
  payload: z.strictObject({ arm: z.string().min(1), rowId: z.string().min(1).optional() }),
});
export type GateArmAnswerRequest = z.infer<typeof GateArmAnswerRequestSchema>;
