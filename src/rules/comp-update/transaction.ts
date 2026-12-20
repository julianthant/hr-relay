import type { z } from "zod";
import { CompensationTargetSchema, type CompensationTarget } from "../../models/ui/ucpath-compensation.js";
import { CompensationVerdictSchema, compensationKey } from "../../models/systems/ucpath/match-compensation.js";
import type { CompensationProbeReadSchema } from "../../models/ui/ucpath-compensation.js";
import { deriveIdempotencyKeyDigest } from "../write-safety/write-safety.js";
import { sha256Hex } from "../validation/sha256.js";
import { canonicalJsonStringify } from "../validation/canonical-json.js";

export function compensationProofMatchesTarget(target: CompensationTarget, proof: CompensationTarget): boolean {
  return Object.keys(CompensationTargetSchema.shape).every(key => Reflect.get(target, key) === Reflect.get(proof, key));
}

export function compensationVerdict(target: CompensationTarget, read: z.output<typeof CompensationProbeReadSchema>, saved: boolean) {
  if (read.state === "filed") return CompensationVerdictSchema.parse(compensationProofMatchesTarget(target, read.proof)
    ? { state: "present", proof: read.proof }
    : { state: "unknown", reason: "A compensation receipt differs from the requested target; reconcile the employee record in UCPath", observedAt: read.observedAt });
  if (read.state === "unknown" || saved) return CompensationVerdictSchema.parse({ state: "unknown",
    reason: read.state === "unknown" ? read.reason : "The compensation submit has no exact receipt; reconcile in UCPath before retrying", observedAt: read.observedAt });
  const queryDigest = sha256Hex(canonicalJsonStringify(target));
  return CompensationVerdictSchema.parse({ state: "absent", evidence: {
    idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", compensationKey(target)), source: "ucpath.paypath.displayed-name",
    sourceState: "ucpath.paypath.compensation-new", observedAt: read.observedAt, queryDigest,
    evidenceRef: `observation:${queryDigest.slice(0, 8)}-${queryDigest.slice(8, 12)}-4000-8000-${queryDigest.slice(12, 24)}`,
  } });
}
