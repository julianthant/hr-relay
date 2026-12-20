import type { z } from "zod";
import { hireProofForTarget } from "../ucpath/hire-verdict.js";
import { UcpathHireProofSchema } from "../../models/ui/ucpath-hire.js";
import { I9RemoteProofSchema } from "../../models/ui/i9-creation.js";
import type { OnboardingWritePlanSchema } from "../../models/workflows/onboarding/read-write-plan.js";
import { OnboardingResultSchema, type HireWriteResultSchema } from "../../models/workflows/onboarding/result.js";

type VerifiedHire = z.output<typeof OnboardingResultSchema.shape.hireWrite>;
type FiledHire = Pick<VerifiedHire, "disposition"> & { output: { receipt: VerifiedHire["receipt"] } };
type RosterAccess = z.output<typeof OnboardingResultSchema.shape.rosterAccess>;
type HireResultOutputs = Readonly<{
  "hire-plan": z.output<typeof OnboardingResultSchema.shape.plan>;
  "write-plan"?: z.output<typeof OnboardingWritePlanSchema>;
  "hire-create"?: FiledHire;
  "hire-receipt"?: VerifiedHire["receipt"];
  "i9-remote-create": { output: { receipt: z.output<typeof I9RemoteProofSchema> } };
  "master-results"?: RosterAccess;
  "concurrent-hire-create"?: FiledHire;
  "concurrent-hire-receipt"?: VerifiedHire["receipt"];
  "concurrent-master-results"?: RosterAccess;
}>;

const omitted = (step: string) => ({ state: "omitted" as const, step });

function verifiedHireWrite(outputs: HireResultOutputs, writePlan: z.output<typeof OnboardingWritePlanSchema>, step: string) {
  const existing = writePlan.hire.mode === "rehire";
  const filed = existing ? outputs["concurrent-hire-create"] : outputs["hire-create"];
  const proof = existing ? outputs["concurrent-hire-receipt"] : outputs["hire-receipt"];
  if (filed !== undefined) {
    const saved = UcpathHireProofSchema.parse(filed.output.receipt);
    const current = UcpathHireProofSchema.parse(proof);
    const target = { ...writePlan.hire, profileId: existing ? null : outputs["i9-remote-create"].output.receipt.profileId };
    if (saved.transactionId !== current.transactionId || saved.emplId !== null && saved.emplId !== current.emplId
      || hireProofForTarget(target, saved) === undefined || hireProofForTarget(target, current) === undefined) {
      throw new Error("hire-result-receipt-mismatch");
    }
  }
  return filed === undefined && proof === undefined
    ? omitted(step)
    : OnboardingResultSchema.shape.hireWrite.parse({ state: "verified", disposition: filed?.disposition, receipt: proof });
}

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
  const hireWrite = verifiedHireWrite(outputs, writePlan, stepKeys.hire);
  const result = { plan: outputs["hire-plan"], subject: writePlan.subject,
    i9: existing ? { state: "not-required" as const }
      : { state: "verified" as const, ...I9RemoteProofSchema.parse(outputs["i9-remote-create"].output.receipt) },
    hireWrite };
  if (filled === undefined) return { ...result, state: "completed-with-manual-steps" as const, rosterAccess: omitted(stepKeys.roster) };
  const applied = filled.state === "recorded" && filled.receiptState === "applied"
    || filled.state === "batch-recorded" && filled.rows.every(row => row.state === "recorded" && row.receiptState === "applied");
  return { ...result, state: applied ? "filed" as const : "master-review-required" as const, rosterAccess: filled };
}
