import { z } from "zod";
import { TaskIdSchema, taskId } from "../../../rules/identity/ids.js";
import { savedObservationSource, type SavedRecordIdentity } from "../../task/write-safety.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { matchesPayRuleReceipt, PayRuleProofSchema, ReviewedPayRuleSchema, type PayRuleProof } from "../../ui/new-kronos-pay-rule.js";
import { payRuleKey, payRuleProofExample, payRuleSubject } from "./match-pay-rule.js";
import { NewKronosReadPayRuleHistory } from "./read-pay-rule-history.js";

function identity({ emplId, effectiveDate, payRule }: PayRuleProof): SavedRecordIdentity {
  return ["new-kronos", "pay-rule", emplId, effectiveDate + "|" + payRule];
}

const output = z.strictObject({ receipt: PayRuleProofSchema });

export const NewKronosSavePayRule = defineTaskContract({
  id: taskId("new-kronos/save-pay-rule"), title: "Save the new pay rule", effect: "commit",
  input: ReviewedPayRuleSchema, output, subject: payRuleSubject,
  errorCodes: ["unexpected-page-state", "subject-mismatch", "staged-value-mismatch"],
  scenarios: ["kronos-pay-rule/transaction", "kronos-pay-rule/uncertain"],
  writeSafety: {
    savedRecovery: {
      membership: "complete-and-stable",
      identify: identity,
      observations: [savedObservationSource(NewKronosReadPayRuleHistory.output, ({ existing }) => existing === null ? [] : [identity(existing)])],
    },
    matchesRetainedProof: matchesPayRuleReceipt,
    currentPresence: {
      scope: "prior-run", failureCode: "WRITE_COMMITTED_EFFECT_ABSENT", mismatchCode: "SAVED_EFFECT_MISMATCH",
      matches: (retained: PayRuleProof, observed: PayRuleProof) => observed.presentAtReview && retained.emplId === observed.emplId
        && retained.effectiveDate === observed.effectiveDate && retained.payRule === observed.payRule,
    },
    completion: {
      kind: "save-verify", verify: { taskId: TaskIdSchema.parse("new-kronos/verify-pay-rule"), effect: "read" },
      proofSchema: PayRuleProofSchema,
      proofFromOutput: (result: z.output<typeof output>) => result.receipt,
      proofFromPresentProbe: ({ proof }: { proof: PayRuleProof }) => proof,
      outputFromProof: (proof: PayRuleProof) => ({ receipt: proof }),
    },
    idempotency: {
      repeat: "forbidden",
      probe: { taskId: TaskIdSchema.parse("new-kronos/match-pay-rule"), effect: "read" }, key: payRuleKey,
      recoveryAbsence: { kind: "unprovable", reason: "The People editor can lag after Save. A missing row cannot prove the earlier Save did not occur." },
    },
  },
  example: { receipt: payRuleProofExample },
});
