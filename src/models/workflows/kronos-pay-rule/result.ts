import { z } from "zod";
import { matchesPayRuleReceipt, PayRuleProofSchema } from "../../ui/new-kronos-pay-rule.js";
import { PayRulePlanSchema } from "./election.js";

export const PayRuleResultSchema = z.strictObject({
  state: z.enum(["skipped", "updated", "already-set"]), plan: PayRulePlanSchema, receipt: PayRuleProofSchema.optional(),
}).refine(result => {
  if (result.state === "skipped") return result.plan.state === "skipped" && result.receipt === undefined;
  if (result.plan.state !== "change" || !result.receipt) return false;
  return matchesPayRuleReceipt(result.plan.target, result.receipt);
}, "The saved rule must match the employee, election and effective date");
