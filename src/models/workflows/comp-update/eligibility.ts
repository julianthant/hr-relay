import { z } from "zod";
import { CompensationJobSchema } from "../../ui/ucpath-compensation.js";
import { UcpathUsDateSchema } from "../../ui/ucpath-smart-hr-termination.js";

export const CompensationIneligibleReasonSchema = z.enum(["no-active-job", "not-stdt3", "no-stdt3-start", "promotion", "lateral-transfer", "position-changed", "rate-changed", "future-effective-date"]);
export const CompensationEligibleSchema = CompensationJobSchema.extend({ state: z.literal("ready"), stdt3StartDate: UcpathUsDateSchema,
  effectiveDate: UcpathUsDateSchema, throughDate: UcpathUsDateSchema });
export const CompensationEligibilitySchema = z.discriminatedUnion("state", [CompensationEligibleSchema,
  z.strictObject({ state: z.literal("ineligible"), reason: CompensationIneligibleReasonSchema, effectiveDate: UcpathUsDateSchema.optional() })]);
