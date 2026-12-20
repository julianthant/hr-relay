import { z } from "zod";
import { PayRuleProofSchema } from "../../ui/new-kronos-pay-rule.js";
import { PayRulePlanSchema } from "./election.js";

export const PayRuleResultSchema = z.strictObject({
  state: z.enum(["skipped", "updated", "already-set"]), plan: PayRulePlanSchema, receipt: PayRuleProofSchema.optional(),
}).refine(result => {
  if (result.state === "skipped") return result.plan.state === "skipped" && result.receipt === undefined;
  if (result.plan.state !== "change" || !result.receipt) return false;
  const { target } = result.plan;
  return target.emplId === result.receipt.emplId && target.effectiveDate === result.receipt.effectiveDate && target.newPayRule === result.receipt.payRule;
}, "The saved rule must match the employee, election and effective date");
