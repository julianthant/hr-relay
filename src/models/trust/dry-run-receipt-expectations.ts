import { z } from "zod";
import { ObligationIdSchema } from "./evidence-obligations.js";
import { RunReceiptConfidenceSchema, RunReceiptResultSchema, VerificationVerdictSchema } from "./receipt-vocabulary.js";

const ReceiptVerificationExpectationSchema = z.array(z.strictObject({
  obligation: ObligationIdSchema,
  verdict: VerificationVerdictSchema,
  mandatory: z.boolean(),
})).min(1);

/** A rehearsal derives `partial` / `unknown`, never `verified`. */
export const DryRunReceiptExpectationSchema = z.strictObject({
  result: RunReceiptResultSchema.extract(["partial", "done-with-warnings", "failed", "cancelled"]),
  confidence: RunReceiptConfidenceSchema.exclude(["verified"]),
  verification: ReceiptVerificationExpectationSchema,
});

/** A transaction-free live read previews no write, so its receipt may truthfully reach `verified-done` / `verified` when its task evidence supports that verdict. */
export const LiveReadReceiptExpectationSchema = z.strictObject({
  result: RunReceiptResultSchema,
  confidence: RunReceiptConfidenceSchema,
  verification: ReceiptVerificationExpectationSchema,
});
