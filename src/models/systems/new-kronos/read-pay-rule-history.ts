import { z } from "zod";
import { FingerprintSchema, taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { PayRuleProofSchema, PayRuleTargetSchema } from "../../ui/new-kronos-pay-rule.js";
import { payRuleReadContract } from "./match-pay-rule.js";

export const NewKronosReadPayRuleHistory = defineTaskContract({
  ...payRuleReadContract,
  id: taskId("new-kronos/read-pay-rule-history"), title: "Check the original pay rule history",
  input: PayRuleTargetSchema,
  output: z.strictObject({ historyDigest: FingerprintSchema, existing: PayRuleProofSchema.nullable() }),
  scenarios: ["kronos-pay-rule/transaction", "kronos-pay-rule/already-set"],
  example: { existing: null, historyDigest: FingerprintSchema.parse("a".repeat(64)) },
});
