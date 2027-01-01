import { z } from "zod";
import { OperatorGateResolutionSchema } from "../workflow/gates.js";

export const GateDecisionOutcomeSchema = z.enum([
  "taken", "not-taken", "blocked", ...OperatorGateResolutionSchema.options,
]);

export const VerificationVerdictSchema = z.enum(["verified", "present", "absent", "unknown", "ambiguous"]);
export const RunReceiptResultSchema = z.enum(["verified-done", "operator-confirmed", "done-with-warnings", "failed", "cancelled", "partial"]);
export const RunReceiptConfidenceSchema = z.enum(["verified", "partial", "unknown"]);
