import { z } from "zod";
import { taskId } from "../../../rules/identity/ids.js";
import { sctIdempotencyKey } from "../../../rules/salary-cost-transfer/plan.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { SctProof } from "../../ui/ucpath-salary-cost-transfer.js";
import { SctPhaseInput, stagedSubject } from "./stage-sct-phase.js";
import { draftExample, VerifySctPhase } from "./verify-sct-phase.js";
import { MatchSctPhase } from "./match-sct-phase.js";

type Proof = z.output<typeof SctProof>;
const policy = {
  effect: "commit",
  output: z.strictObject({ receipt: SctProof }),
  errorCodes: ["subject-mismatch", "unexpected-page-state"] as const, subject: stagedSubject, scenarios: ["salary-cost-transfer/submitted"],
  writeSafety: {
    completion: { kind: "save-verify", verify: { taskId: VerifySctPhase.id, effect: "read" }, proofSchema: SctProof,
      effectIdentity: ({ observedAt: _observedAt, ...effect }: Proof) => effect,
      proofFromOutput: (output: { receipt: Proof }) => output.receipt,
      proofFromPresentProbe: ({ proof }: { proof: Proof }) => proof, outputFromProof: (receipt: Proof) => ({ receipt }) },
    idempotency: { probe: { taskId: MatchSctPhase.id, effect: "read" }, repeat: "forbidden",
      key: ({ target }: z.output<typeof SctPhaseInput>) => sctIdempotencyKey(target),
      recoveryAbsence: { kind: "operator-only", reason: "Check the saved draft and approval in UCPath. An empty search cannot prove a transfer action failed." } },
  },
} as const;
const run = SctProof.parse({ phase: "run", draft: draftExample, groups: [{ groupId: "A", dates: ["09/26/2026"] }], observedAt: draftExample.observedAt });
const validation = SctProof.parse({ phase: "validate", run, comments: "Retroactively charging Work Study for PPE 09/26/2026.",
  reasonCode: "Other (Specify in Comments)", choices: [{ groupId: "A", label: "Apply Work-study" }], messages: "", submitEnabled: true, observedAt: draftExample.observedAt });
const submitted = SctProof.parse({ phase: "submit", validation, transactionId: draftExample.draftId, status: "Submitted", approval: "Pending", observedAt: draftExample.observedAt });
export const SaveSctDraft = defineTaskContract({
  ...policy, id: taskId("ucpath/save-sct-draft"), title: "Save transfer draft",
  input: SctPhaseInput.refine(input => input.target.phase === "draft"), example: { receipt: draftExample },
});
export const CreateSctRedistribution = defineTaskContract({
  ...policy, id: taskId("ucpath/create-sct-redistribution"), title: "Run redistribution",
  input: SctPhaseInput.refine(input => input.target.phase === "run"), example: { receipt: run },
});
export const SaveSctValidation = defineTaskContract({
  ...policy, id: taskId("ucpath/save-sct-validation"), title: "Validate and Save",
  input: SctPhaseInput.refine(input => input.target.phase === "validate"), example: { receipt: validation },
});
export const SubmitSct = defineTaskContract({
  ...policy, id: taskId("ucpath/submit-sct"), title: "Submit transfer",
  input: SctPhaseInput.refine(input => input.target.phase === "submit"), example: { receipt: submitted },
});
