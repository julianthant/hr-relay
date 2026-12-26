import { z } from "zod";
import { NodeIdSchema } from "../../rules/identity/ids.js";

export const EarlierWriteEvidenceSchema = z.strictObject({
  idempotencyKey: z.string().min(1), storedInputs: z.array(z.unknown()).readonly(), subjectNameMatches: z.boolean().optional(),
  saved: z.strictObject({ proof: z.unknown() }).optional(),
});
export const UNREVIEWED_TRANSACTION = "hire-other-transaction-unreviewed";
export type EarlierWriteEvidence = z.infer<typeof EarlierWriteEvidenceSchema>;

export const RuntimeFunctionSchema = z.custom<(...args: never[]) => unknown>(
  (value) => typeof value === "function",
  "expected a function",
);

export const CompetingWriteSchema = z.strictObject({
  sourceNode: NodeIdSchema, businessKeyPrefix: RuntimeFunctionSchema, matches: RuntimeFunctionSchema,
  missingSource: z.string().min(1), conflict: z.string().min(1),
});

export const OneOpenWriteSchema = z.strictObject({ sourceNode: NodeIdSchema, blocks: RuntimeFunctionSchema });
