import { z } from "zod";
import { taskId } from "../../../rules/identity/ids.js";
import { probeVerdictSchema } from "../../../rules/write-safety/write-safety-primitives.js";
import { ContractFieldPathSchema, defineTaskContract } from "../../task/task-contract.js";
import { PayRuleProofSchema, ReviewedPayRuleSchema, PEOPLE_DISPLAYED_EID, type PayRuleTarget } from "../../ui/new-kronos-pay-rule.js";

export const PayRuleVerdictSchema = probeVerdictSchema(PayRuleProofSchema);
export type PayRuleVerdict = z.infer<typeof PayRuleVerdictSchema>;

export function payRuleKey(input: PayRuleTarget) {
  return ["new-kronos:pay-rule", input.emplId, input.effectiveDate].join("|");
}

export const payRuleSubject = Object.freeze({
  kind: "person", expected: { fromInput: ContractFieldPathSchema.parse("emplId"), identity: "eid" },
  observe: PEOPLE_DISPLAYED_EID, match: "normalized-exact-eid", requiredAt: "after-prepare-before-fence",
} as const);

export const payRuleProofExample = PayRuleProofSchema.parse({
  kind: "new-kronos-pay-rule", emplId: "10000001", effectiveDate: "2026-07-01", payRule: "SX-8-OT-30", source: "people-reload",
});

export const payRuleReadContract = Object.freeze({
  effect: "read", input: ReviewedPayRuleSchema, output: PayRuleVerdictSchema, errorCodes: ["unexpected-page-state", "subject-mismatch"],
  subject: { ...payRuleSubject, requiredAt: "before-subject-read" },
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" }, provenance: { default: "live" },
  example: { state: "present", proof: payRuleProofExample },
} as const);

export const NewKronosMatchPayRule = defineTaskContract({
  ...payRuleReadContract,
  input: ReviewedPayRuleSchema.safeExtend({ reuse: z.literal(true).optional() }),
  id: taskId("new-kronos/match-pay-rule"), title: "Check for an existing pay rule",
  scenarios: ["kronos-pay-rule/transaction", "kronos-pay-rule/already-set"],
});
