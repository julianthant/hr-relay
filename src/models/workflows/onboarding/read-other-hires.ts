import { z } from "zod";
import { taskId } from "../../../rules/identity/ids.js";
import { SearchPersonMatchOutputSchema } from "../../systems/ucpath/search-person-match.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { UcpathHireFindingSchema, UcpathHireScanSchema } from "../../ui/ucpath-hire.js";
import { HireSubjectSchema } from "./match-hire-subject.js";
import { HirePlanSchema } from "./read-hire-plan.js";

export const OnboardingReadOtherHires = defineTaskContract({
  id: taskId("workflow:onboarding/read-other-hires"), title: "Find other hire transactions", effect: "read",
  input: z.strictObject({ employee: HirePlanSchema.shape.employee, match: SearchPersonMatchOutputSchema, subject: HireSubjectSchema, findings: UcpathHireScanSchema }),
  output: z.strictObject({ review: z.enum(["needed", "not-needed"]),
    transactions: z.array(UcpathHireFindingSchema.pick({ transactionId: true, approvalStatus: true, effectiveDate: true, positionNumber: true })) }),
  errorCodes: ["ONBOARDING_WRITE_REVIEW_REFUSED"], subject: { kind: "none", reason: "Selects the person's other transactions from the complete UCPath findings of this run" },
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" }, provenance: { default: "derived" }, scenarios: ["onboarding/write-transactions"],
  example: { review: "needed", transactions: [] },
});
