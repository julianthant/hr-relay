import { z } from "zod";
import { CompensationInput } from "../../../../models/workflows/comp-update/input.js";
import { CompensationEligibilitySchema, CompensationEligibleSchema } from "../../../../models/workflows/comp-update/eligibility.js";
import { CompensationPlanSchema, ReadCompensationTransactionPlan } from "../../../../models/workflows/comp-update/read-transaction-plan.js";
import { ReadCompensationOutcome } from "../../../../models/workflows/comp-update/read-outcome.js";
import { NewKronosReadCompensationWorkHistory } from "../../../../models/systems/new-kronos/read-compensation-work-history.js";
import { defineStep, inheritStepProof, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";
import { ELIGIBILITY_STEP, buildEligibility } from "../eligibility/step.js";

export const WORK_HISTORY_STEP = Object.freeze({
  operatorFields: [
    { label: "Effective date", sources: [{ nodeId: "compensation-plan", kind: "output", fieldPath: "target.effectiveDate" }], example: "06/11/2026" },
    { label: "New hourly rate", sources: [{ nodeId: "compensation-plan", kind: "output", fieldPath: "target.newRate" }], example: "18.25" },
  ] as const,
 ...defineWorkflowStep({ key: "work-history", label: "Verify worked hours" }), system: "new-kronos" as const,
  description: "Read the verified employee's complete timecard windows from the effective date through Pacific today, most recent first. Require a punched day with positive Daily hours and a clock-in during the current Pacific month.",
});
export function buildWorkHistory(author: WorkflowAuthor<typeof CompensationInput>, additionalTargets: readonly string[] = []) {
  const eligibility = buildEligibility(author);
  const route = author.branch({ id: "eligibility-route", step: ELIGIBILITY_STEP, cases: {
    eligible: ["work-history", "compensation-plan", ...additionalTargets], ineligible: ["eligibility-outcome"],
  } }, [eligibility.read], ({ outputs }) => outputs["compensation-eligibility"].state === "ready" ? "eligible" : "ineligible");
  const ineligible = author.task({ id: "eligibility-outcome", step: ELIGIBILITY_STEP, contract: ReadCompensationOutcome, replay: "always-rerun" }, [eligibility.read],
    ({ outputs }) => CompensationEligibilitySchema.options[1].parse(outputs["compensation-eligibility"]));
  const history = author.task({ id: "work-history", step: WORK_HISTORY_STEP, contract: NewKronosReadCompensationWorkHistory, replay: "always-rerun" }, [eligibility.read], ({ outputs }) => {
    const job = CompensationEligibleSchema.parse(outputs["compensation-eligibility"]);
    return { emplId: job.emplId, expectedName: job.expectedName, rangeStart: job.effectiveDate, rangeEnd: job.throughDate };
  });
  const plan = author.task({ id: "compensation-plan", step: WORK_HISTORY_STEP, contract: ReadCompensationTransactionPlan, replay: "always-rerun" }, [eligibility.read, history],
    ({ outputs }) => ({ eligibility: CompensationEligibleSchema.parse(outputs["compensation-eligibility"]), history: outputs["work-history"] }));
  return { ...eligibility, ineligible, history, plan,
    steps: [[ELIGIBILITY_STEP, [eligibility.read, route, ineligible]], [WORK_HISTORY_STEP, [history, plan]]] as const,
    result: author.result(z.union([CompensationEligibilitySchema.options[1], CompensationPlanSchema]), [ineligible, plan],
      ({ outputs }) => outputs["eligibility-outcome"]?.state === "ineligible" ? outputs["eligibility-outcome"] : outputs["compensation-plan"]) };
}
export const compensationWorkHistoryDefinition = defineStep({ group: WORK_HISTORY_STEP, build: buildWorkHistory,
  proof: { id: "comp-update-work-history", order: 61, build: (parent: WorkflowDefinition<typeof CompensationInput>) => ({ ...inheritStepProof(parent),
    code: "cuwh", label: "Compensation work history", summary: WORK_HISTORY_STEP.description, steps: (author: WorkflowAuthor<typeof CompensationInput>) => buildWorkHistory(author) }) },
});
