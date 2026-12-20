import type { z } from "zod";
import { CompensationTargetSchema, type CompensationTarget } from "../../models/ui/ucpath-compensation.js";
import { CompensationVerdictSchema } from "../../models/systems/ucpath/match-compensation.js";
import type { CompensationProbeReadSchema } from "../../models/ui/ucpath-compensation.js";

export function compensationProofMatchesTarget(target: CompensationTarget, proof: CompensationTarget): boolean {
  return Object.keys(CompensationTargetSchema.shape).every(key => Reflect.get(target, key) === Reflect.get(proof, key));
}

export function compensationVerdict(target: CompensationTarget, read: z.output<typeof CompensationProbeReadSchema>) {
  if (read.state === "filed") return CompensationVerdictSchema.parse(compensationProofMatchesTarget(target, read.proof)
    ? { state: "present", proof: read.proof }
    : { state: "unknown", reason: "A compensation receipt differs from the requested target; reconcile the employee record in UCPath", observedAt: read.observedAt });
  return CompensationVerdictSchema.parse({ state: "unknown",
    reason: read.state === "unknown" ? read.reason : "A NEW PayPath page does not establish that no compensation transaction was filed; reconcile in UCPath", observedAt: read.observedAt });
}
