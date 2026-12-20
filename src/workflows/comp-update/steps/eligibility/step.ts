import { CompensationInput } from "../../../../models/workflows/comp-update/input.js";
import { CompensationEligibilitySchema } from "../../../../models/workflows/comp-update/eligibility.js";
import { UcpathReadCompensationEligibility } from "../../../../models/systems/ucpath/read-compensation-eligibility.js";
import { defineStep, inheritStepProof, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";

export const ELIGIBILITY_STEP = Object.freeze({ ...defineWorkflowStep({ key: "eligibility", label: "Verify eligible employment" }), system: "ucpath" as const,
  description: "Require one active HDH employment record and join complete General, Job Information, Work Location and Compensation history. Start the increase after ten full weeks in the first STDT 3 stint; stop for a disqualifying change or a future date.",
});
export function buildEligibility(author: WorkflowAuthor<typeof CompensationInput>) {
  const read = author.task({ id: "compensation-eligibility", step: ELIGIBILITY_STEP, contract: UcpathReadCompensationEligibility, replay: "always-rerun" }, [], ({ input }) => input);
  return { read, steps: [[ELIGIBILITY_STEP, [read]]] as const,
    result: author.result(CompensationEligibilitySchema, [read], ({ outputs }) => outputs["compensation-eligibility"]) };
}
export const compensationEligibilityDefinition = defineStep({ group: ELIGIBILITY_STEP, build: buildEligibility,
  proof: { id: "comp-update-eligibility", order: 60, build: (parent: WorkflowDefinition<typeof CompensationInput>) => ({ ...inheritStepProof(parent),
    code: "cue", label: "Compensation eligibility", summary: ELIGIBILITY_STEP.description, steps: buildEligibility }) },
});
