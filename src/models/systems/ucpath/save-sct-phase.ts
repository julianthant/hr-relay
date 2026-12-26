import { z } from "zod";
import { taskId } from "../../../rules/identity/ids.js";
import { matchesSctProofTarget, sctIdempotencyKey, sctSelectionOf } from "../../../rules/salary-cost-transfer/plan.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { type SctProof, SctDraftProof, SctRunProof, SctValidationProof, SctSubmissionProof } from "../../ui/ucpath-salary-cost-transfer.js";
import { SctPhaseInput, stagedSubject } from "./stage-sct-phase.js";
import { draftExample, VerifySctPhase } from "./verify-sct-phase.js";
import { MatchSctPhase } from "./match-sct-phase.js";

type Proof = z.output<typeof SctProof>;
function policy<T extends z.ZodType<Proof, z.input<typeof SctProof>>>(proofSchema: T) {
  return {
    effect: "commit",
    output: z.strictObject({ receipt: proofSchema }),
    errorCodes: ["subject-mismatch", "unexpected-page-state"] as const, subject: stagedSubject, scenarios: ["salary-cost-transfer/submitted"],
    writeSafety: {
      savedRecovery: { membership: "complete-and-stable", identify: (proof: Proof) => {
        const draft = proof.phase === "draft" ? proof : proof.phase === "run" ? proof.draft
          : proof.phase === "validate" ? proof.run.draft : proof.validation.run.draft;
        return ["ucpath", "salary-cost-transfer", draft.draftId, proof.phase] as const;
      } },
      matchesRetainedProof: ({ target, expectedName }: z.output<typeof SctPhaseInput>, proof: Proof) =>
        expectedName === sctSelectionOf(target).expectedName && matchesSctProofTarget(target, proof),
      completion: { kind: "save-verify", verify: { taskId: VerifySctPhase.id, effect: "read" }, proofSchema,
        effectIdentity: ({ observedAt: _observedAt, ...effect }: Proof) => effect,
        proofFromOutput: (output: { receipt: Proof }) => proofSchema.parse(output.receipt),
        proofFromPresentProbe: ({ proof }: { proof: Proof }) => proofSchema.parse(proof),
        outputFromProof: (receipt: Proof) => ({ receipt: proofSchema.parse(receipt) }) },
      idempotency: { probe: { taskId: MatchSctPhase.id, effect: "read" }, repeat: "forbidden",
        key: ({ target }: z.output<typeof SctPhaseInput>) => sctIdempotencyKey(target),
        recoveryAbsence: { kind: "unprovable", reason: "Check the saved draft and approval in UCPath. An empty search cannot prove a transfer action failed." } },
    },
  } as const;
}
const run = SctRunProof.parse({ phase: "run", draft: draftExample,
  groups: [{ groupId: "A", members: [{ rowId: "member-earned", payEndDate: "09/26/2026" }] }], observedAt: draftExample.observedAt });
const validation = SctValidationProof.parse({ phase: "validate", run, comments: "Retroactively charging Work Study for PPE 09/26/2026.",
  reasonCode: "Other (Specify in Comments)", choices: [{ groupId: "A", label: "Apply Work-study" }], messages: "", submitEnabled: true, observedAt: draftExample.observedAt });
const submitted = SctSubmissionProof.parse({ phase: "submit", validation, transactionId: draftExample.draftId, status: "Submitted", approval: "Pending", observedAt: draftExample.observedAt });
export const SaveSctDraft = defineTaskContract({
  ...policy(SctDraftProof), id: taskId("ucpath/save-sct-draft"), title: "Save transfer draft",
  input: SctPhaseInput.refine(input => input.target.phase === "draft"), example: { receipt: draftExample },
});
export const CreateSctRedistribution = defineTaskContract({
  ...policy(SctRunProof), id: taskId("ucpath/create-sct-redistribution"), title: "Run redistribution",
  input: SctPhaseInput.refine(input => input.target.phase === "run"), example: { receipt: run },
});
export const SaveSctValidation = defineTaskContract({
  ...policy(SctValidationProof), id: taskId("ucpath/save-sct-validation"), title: "Validate and Save",
  input: SctPhaseInput.refine(input => input.target.phase === "validate"), example: { receipt: validation },
});
export const SubmitSct = defineTaskContract({
  ...policy(SctSubmissionProof), id: taskId("ucpath/submit-sct"), title: "Submit transfer",
  input: SctPhaseInput.refine(input => input.target.phase === "submit"), example: { receipt: submitted },
});
