import { z } from "zod";
import { HirePlanSchema } from "./read-hire-plan.js";
import { HireSubjectSchema } from "./match-hire-subject.js";
import { I9RemoteProofSchema } from "../../ui/i9-creation.js";
import { UcpathHireProofSchema } from "../../ui/ucpath-hire.js";
import { WorkflowWorkbookResultSchema } from "../../processing/workbooks/read-result.js";
import { OmittedStepResultArmSchema } from "../../workflow/step-omission.js";
import { VerifiedWriteDispositionSchema } from "../../write-safety/write-resolution.js";
export const OnboardingResultSchema = z.strictObject({
  state: z.enum(["filed", "master-review-required"]), plan: HirePlanSchema, subject: HireSubjectSchema,
  i9: z.union([z.strictObject({ state: z.literal("not-required") }), I9RemoteProofSchema.safeExtend({ state: z.literal("verified") })]),
  hireWrite: z.strictObject({ state: z.literal("verified"), disposition: VerifiedWriteDispositionSchema, receipt: UcpathHireProofSchema }),
  rosterAccess: WorkflowWorkbookResultSchema,
});

export const HireWriteResultSchema = OnboardingResultSchema.extend({
  state: z.enum(["filed", "master-review-required", "completed-with-manual-steps"]),
  subject: z.union([OnboardingResultSchema.shape.subject, OmittedStepResultArmSchema]),
  i9: z.union([OnboardingResultSchema.shape.i9, OmittedStepResultArmSchema]),
  hireWrite: z.union([OnboardingResultSchema.shape.hireWrite, OmittedStepResultArmSchema]),
  rosterAccess: z.union([OnboardingResultSchema.shape.rosterAccess, OmittedStepResultArmSchema]),
}).refine(result => result.state === "completed-with-manual-steps" ? result.rosterAccess.state === "omitted"
  : OnboardingResultSchema.safeParse(result).success, "Verified completion needs its verified hire and roster results");
