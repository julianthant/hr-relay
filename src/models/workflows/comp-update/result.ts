import { z } from "zod";
import { CompensationEligibilitySchema } from "./eligibility.js";
import { CompensationProofSchema, CompensationTargetSchema } from "../../ui/ucpath-compensation.js";
import { UcpathUsDateSchema } from "../../ui/ucpath-smart-hr-termination.js";

export const CompensationReviewSchema = z.strictObject({ state: z.literal("needs-review"), reason: z.enum(["no-worked-hours", "no-current-month-clock-in"]),
  effectiveDate: UcpathUsDateSchema, throughDate: UcpathUsDateSchema, lastDateWorked: UcpathUsDateSchema.nullable(), lastClockInDate: UcpathUsDateSchema.nullable() });
export const CompensationResultSchema = z.discriminatedUnion("state", [CompensationEligibilitySchema.options[1], CompensationReviewSchema,
  z.strictObject({ state: z.literal("saved"), target: CompensationTargetSchema, receipt: CompensationProofSchema }),
  z.strictObject({ state: z.literal("already-filed"), target: CompensationTargetSchema, receipt: CompensationProofSchema }),
]);
