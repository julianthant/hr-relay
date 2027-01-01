import { z } from "zod";
import { savedObservationSource, type SavedRecordIdentity } from "../../task/write-safety.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { hireProofForTarget } from "../../../rules/ucpath/hire-verdict.js";
import { hireBlocksAnother } from "../../../rules/ucpath/hire-person.js";
import { NodeIdSchema, taskId, TaskIdSchema } from "../../../rules/identity/ids.js";
import { UcpathHireTargetSchema, UcpathHireProofSchema, UcpathHireScanSchema, type UcpathHireFinding, UCPATH_HIRE_PROOF_EXAMPLE, ucpathHireKey } from "../../ui/ucpath-hire.js";
import { UCPATH_HIRE_SUBJECT_CONTRACT } from "./hire-contract.js";

function identifyHire({ email, transactionId }: UcpathHireFinding): SavedRecordIdentity {
  return ["ucpath", "hire", email.toLowerCase(), transactionId];
}

const Output = z.strictObject({ receipt: UcpathHireProofSchema });
export const UcpathCreateHire = defineTaskContract({ id: taskId("ucpath/create-hire"), title: "Submit UCPath hire", effect: "commit", launch: { state: "live" },
  input: UcpathHireTargetSchema, output: Output, subject: UCPATH_HIRE_SUBJECT_CONTRACT, errorCodes: ["UCPATH_HIRE_REFUSED"], scenarios: ["onboarding/write-transactions"],
  writeSafety: {
    matchesRetainedProof: (input, proof) => hireProofForTarget(input, proof) !== undefined,
    savedRecovery: { membership: "complete-and-stable", identify: identifyHire, observations: [
      savedObservationSource(UcpathHireProofSchema, proof => [identifyHire(proof)]),
      savedObservationSource(UcpathHireScanSchema, scan => scan.rows.map(identifyHire)),
    ] },
    completion: { kind: "save-verify", verify: { taskId: TaskIdSchema.parse("ucpath/verify-hire"), effect: "read" }, proofSchema: UcpathHireProofSchema,
      proofFromOutput: (output: z.output<typeof Output>) => output.receipt,
      proofFromPresentProbe: (verdict: { proof: z.output<typeof UcpathHireProofSchema> }) => verdict.proof,
      outputFromProof: (proof: z.output<typeof UcpathHireProofSchema>) => ({ receipt: proof }) },
    idempotency: { probe: { taskId: TaskIdSchema.parse("ucpath/match-hire"), effect: "read" }, key: ucpathHireKey, repeat: "forbidden",
      oneOpenWrite: { sourceNode: NodeIdSchema.parse("write-plan"), blocks: hireBlocksAnother },
      recoveryAbsence: { kind: "operator-only", reason: "UCPath hire propagation has no verified negative-recovery window; uncertain submissions require operator resolution" } },
  }, example: { receipt: UCPATH_HIRE_PROOF_EXAMPLE } });
