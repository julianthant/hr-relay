import { PERSON_LOOKUP_EXAMPLE_EID } from "../../../../models/workflows/person-lookup/input.js";
import { CompensationInput } from "../../../../models/workflows/comp-update/input.js";
import { CompensationEligibilitySchema } from "../../../../models/workflows/comp-update/eligibility.js";
import { UcpathReadCompensationEligibility } from "../../../../models/systems/ucpath/read-compensation-eligibility.js";
import { defineStep, inheritStepProof, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";

export const ELIGIBILITY_STEP = Object.freeze({ ...defineWorkflowStep({ key: "eligibility", label: "Verify eligible employment" }), system: "ucpath" as const,
  description: "Require one active HDH employment record and join complete General, Job Information, Work Location and Compensation history. Start the increase after ten full weeks in the first STDT 3 stint; stop for a disqualifying change or a future date.",
  review: { pages: [{ id: "eligible-job", title: "Employment and Workforce Job Summary", mode: "Read only", nodeIds: ["compensation-eligibility"],
    lines: [{ id: "check-job", kind: "check", text: "Verify the employee, one active HDH job, the position and complete job history across all four tabs.", nodeIds: ["compensation-eligibility"] },
      { id: "check-eligibility", kind: "check", text: "Calculate the effective date and refuse a disqualifying change.", nodeIds: ["compensation-eligibility"] }],
    fields: [{ id: "employee-id", label: "Employee ID", inputField: "emplId", example: PERSON_LOOKUP_EXAMPLE_EID,
      source: { origin: "Run input", detail: "The employee ID entered when the run started.", chain: [] } }],
  }], branchLabels: [] },
} as const);
export function buildEligibility(author: WorkflowAuthor<typeof CompensationInput>) {
  const read = author.task({ id: "compensation-eligibility", step: ELIGIBILITY_STEP, contract: UcpathReadCompensationEligibility, replay: "always-rerun" }, [], ({ input }) => input);
  return { read, steps: [[ELIGIBILITY_STEP, [read]]] as const,
    result: author.result(CompensationEligibilitySchema, [read], ({ outputs }) => outputs["compensation-eligibility"]) };
}
export const compensationEligibilityDefinition = defineStep({ group: ELIGIBILITY_STEP, build: buildEligibility,
  proof: { id: "comp-update-eligibility", order: 60, build: (parent: WorkflowDefinition<typeof CompensationInput>) => ({ ...inheritStepProof(parent),
    code: "cue", label: "Compensation eligibility", summary: ELIGIBILITY_STEP.description, steps: buildEligibility }) },
});
