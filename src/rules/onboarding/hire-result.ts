import type { z } from "zod";
import { I9RemoteProofSchema } from "../../models/ui/i9-creation.js";
import type { OnboardingWritePlanSchema } from "../../models/workflows/onboarding/read-write-plan.js";
import { OnboardingResultSchema, type HireWriteResultSchema } from "../../models/workflows/onboarding/result.js";

type VerifiedHire = z.output<typeof OnboardingResultSchema.shape.hireWrite>;
type RosterAccess = z.output<typeof OnboardingResultSchema.shape.rosterAccess>;
type HireResultOutputs = Readonly<{
  "hire-plan": z.output<typeof OnboardingResultSchema.shape.plan>;
  "write-plan"?: z.output<typeof OnboardingWritePlanSchema>;
  "hire-create"?: Pick<VerifiedHire, "disposition">;
  "hire-receipt"?: VerifiedHire["receipt"];
  "i9-remote-create": { output: { receipt: z.output<typeof I9RemoteProofSchema> } };
  "master-results"?: RosterAccess;
  "concurrent-hire-create"?: Pick<VerifiedHire, "disposition">;
  "concurrent-hire-receipt"?: VerifiedHire["receipt"];
  "concurrent-master-results"?: RosterAccess;
}>;

const omitted = (step: string) => ({ state: "omitted" as const, step });

export function deriveHireResult(
  outputs: HireResultOutputs,
  stepKeys: Readonly<{ i9: string; hire: string; roster: string }>,
): z.input<typeof HireWriteResultSchema> {
  const writePlan = outputs["write-plan"];
  if (writePlan === undefined) return {
    state: "completed-with-manual-steps" as const, plan: outputs["hire-plan"], subject: omitted(stepKeys.i9), i9: omitted(stepKeys.i9),
    hireWrite: omitted(stepKeys.hire), rosterAccess: omitted(stepKeys.roster),
  };
  const existing = writePlan.hire.mode === "rehire";
  const filled = existing ? outputs["concurrent-master-results"] : outputs["master-results"];
  const filed = existing ? outputs["concurrent-hire-create"] : outputs["hire-create"];
  const proof = existing ? outputs["concurrent-hire-receipt"] : outputs["hire-receipt"];
  const hireWrite = filed === undefined && proof === undefined
    ? omitted(stepKeys.hire)
    : OnboardingResultSchema.shape.hireWrite.parse({ state: "verified", disposition: filed?.disposition, receipt: proof });
  const result = { plan: outputs["hire-plan"], subject: writePlan.subject,
    i9: existing ? { state: "not-required" as const }
      : { state: "verified" as const, ...I9RemoteProofSchema.parse(outputs["i9-remote-create"].output.receipt) },
    hireWrite };
  if (filled === undefined) return { ...result, state: "completed-with-manual-steps" as const, rosterAccess: omitted(stepKeys.roster) };
  const applied = filled.state === "recorded" && filled.receiptState === "applied"
    || filled.state === "batch-recorded" && filled.rows.every(row => row.state === "recorded" && row.receiptState === "applied");
  return { ...result, state: applied ? "filed" as const : "master-review-required" as const, rosterAccess: filled };
}
