import { CompensationInput } from "../../../../models/workflows/comp-update/input.js";
import { CompensationResultSchema, CompensationReviewSchema } from "../../../../models/workflows/comp-update/result.js";
import { ReadCompensationOutcome } from "../../../../models/workflows/comp-update/read-outcome.js";
import { CompensationTargetSchema } from "../../../../models/ui/ucpath-compensation.js";
import { UcpathStageCompensation } from "../../../../models/systems/ucpath/stage-compensation.js";
import { UcpathSubmitCompensation } from "../../../../models/systems/ucpath/submit-compensation.js";
import { defineStep, defineStepEntries, inheritStepProof, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";
import { buildWorkHistory } from "../work-history/step.js";

const TRANSACTION_STEP = Object.freeze({ ...defineWorkflowStep({ key: "transaction", label: "Prepare and submit compensation" }), system: "ucpath" as const,
  description: "Require one unambiguous job and a verified independent transaction search before staging a raise. Transaction ID NEW alone cannot authorize preparation or submission. Linked saved-detail proof is required before live submission can be enabled.",
  review: { pages: [{ id: "compensation-evidence", title: "PayPath compensation evidence", mode: "Read only", nodeIds: ["save-compensation"],
    lines: [{ id: "verify-absence", kind: "check", text: "A NEW form cannot prove that no compensation transaction was filed. Live preparation and submission stop here until independent proof exists.", nodeIds: ["save-compensation"] },
      { id: "verify-saved-target", kind: "check", text: "Require a linked saved receipt for the exact employee, record, position, date, rates, action and comments before declaring the transaction saved.", nodeIds: ["save-compensation"] }],
    fields: [],
  }], branchLabels: [] },
} as const);
const saveEntry = defineStepEntries(TRANSACTION_STEP).transaction("save-compensation", { label: "Submit compensation transaction", prepare: UcpathStageCompensation, commit: UcpathSubmitCompensation,
  dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 120_000 });
export function buildCompensationTransaction(author: WorkflowAuthor<typeof CompensationInput>) {
  const reads = buildWorkHistory(author, ["work-history-route"]);
  const [workHistoryGroup, workHistoryEntries] = reads.steps[1];
  const route = author.branch({ id: "work-history-route", step: workHistoryGroup, cases: { ready: ["save-compensation", "validated-result"], review: ["work-review-outcome"] } },
    [reads.plan], ({ outputs }) => outputs["compensation-plan"].state === "ready" ? "ready" : "review");
  const review = author.task({ id: "work-review-outcome", step: TRANSACTION_STEP, contract: ReadCompensationOutcome, replay: "always-rerun" }, [reads.plan],
    ({ outputs }) => CompensationReviewSchema.parse(outputs["compensation-plan"]));
  const target = ({ outputs }: { outputs: { "compensation-plan": { state: string; target?: unknown } } }) => CompensationTargetSchema.parse(outputs["compensation-plan"].target);
  const saved = author.transaction(saveEntry, [reads.plan], { prepareBind: target, commitBind: target });
  const validated = author.task({ id: "validated-result", step: TRANSACTION_STEP, contract: ReadCompensationOutcome, replay: "always-rerun" }, [reads.plan, saved], ({ outputs }) => ({
    state: outputs["save-compensation"].disposition === "committed" ? "saved" as const : "already-filed" as const,
    target: target({ outputs }), receipt: outputs["save-compensation"].output.receipt,
  }));
  const routedWorkHistory = author.group(workHistoryGroup, { review: { ...workHistoryGroup.review, branchLabels: [
    { nodeId: "work-history-route", outcome: "ready", label: "Work history verified" },
    { nodeId: "work-history-route", outcome: "review", label: "Work history requires review" },
  ] } });
  return { steps: [reads.steps[0], [routedWorkHistory, [...workHistoryEntries, route]], [TRANSACTION_STEP, [review, saved, validated]]] as const,
    result: author.result(CompensationResultSchema, [reads.ineligible, review, validated], ({ outputs }) => {
      const result = outputs["eligibility-outcome"] ?? outputs["work-review-outcome"] ?? outputs["validated-result"];
      if (result === undefined) throw new Error("Compensation outcome was not confirmed");
      return result;
    }) };
}
export const compensationTransactionDefinition = defineStep({ group: TRANSACTION_STEP, build: buildCompensationTransaction,
  proof: { id: "comp-update-transaction", order: 62, build: (parent: WorkflowDefinition<typeof CompensationInput>) => ({ ...inheritStepProof(parent),
    code: "cut", label: "Compensation transaction", summary: TRANSACTION_STEP.description, steps: buildCompensationTransaction }) },
});
