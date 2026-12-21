import { z } from "zod";
import { FingerprintSchema, taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { ReviewedPayRuleSchema, PAY_RULE_STAGED } from "../../ui/new-kronos-pay-rule.js";
import { payRuleSubject } from "./match-pay-rule.js";

export const NewKronosStagePayRule = defineTaskContract({
  id: taskId("new-kronos/stage-pay-rule"), title: "Stage the new pay rule", effect: "prepare",
  input: ReviewedPayRuleSchema, output: z.strictObject({ staged: ReviewedPayRuleSchema, stagedPageState: z.literal(PAY_RULE_STAGED) }),
  subject: payRuleSubject, checkpoint: "in-memory-only",
  errorCodes: ["unexpected-page-state", "subject-mismatch", "staged-value-mismatch", "BROWSER_SCREENSHOT_CAPTURE_FAILED"],
  scenarios: ["kronos-pay-rule/transaction"],
  example: { stagedPageState: PAY_RULE_STAGED, staged: {
    historyDigest: FingerprintSchema.parse("a".repeat(64)),
    emplId: "10000001", effectiveDate: "2026-07-01", currentPayRule: "SX-8-CT-30", newPayRule: "SX-8-OT-30",
  } },
});
