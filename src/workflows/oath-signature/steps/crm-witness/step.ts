import { ReadApprovedOcrRecord } from "../../../../models/processing/ocr/read-approved-record.js";
import { CrmReadOathWitness } from "../../../../models/systems/crm/read-oath-witness.js";
import { OathSignatureInputSchema } from "../../../../models/workflows/oath-signature/input.js";
import { ReadOathSignaturePlan } from "../../../../models/workflows/oath-signature/read-signature-plan.js";
import { defineStep, defineStepEntries, inheritStepProof, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";

const CRM_WITNESS_STEP = Object.freeze({ ...defineWorkflowStep({ key: "crm-witness", label: "Verify CRM Oath Signature" }), system: "crm" as const,
  review: { pages: [{ id: "crm-witness", title: "Onboarding History", mode: "Read only", nodeIds: ["approved-signer", "crm-witness", "signature-plan"],
    lines: [
      { id: "authenticate-signer", kind: "check", text: "For a PDF signer, verify the exact approved OCR record and its parent run.", nodeIds: ["approved-signer"] },
      { id: "verify-crm-identity", kind: "check", text: "Open every plausible CRM record and require one exact displayed employee ID.", nodeIds: ["crm-witness"] },
      { id: "read-witness-date", kind: "read", text: "Read First Day of Service and the transition to Witness Ceremony Oath New Hire Signed.", nodeIds: ["crm-witness"] },
      { id: "resolve-date", kind: "check",
        text: "Use the supplied signature date when present, otherwise the verified CRM witness date. Stop on an invalid date or employment conflict.", nodeIds: ["signature-plan"] },
    ], fields: [] }], branchLabels: [] } as const });
const entries = defineStepEntries(CRM_WITNESS_STEP);

export function buildCrmWitness(author: WorkflowAuthor<typeof OathSignatureInputSchema>) {
  const approved = author.task({ ...entries.task("approved-signer", ReadApprovedOcrRecord, { replay: "always-rerun" }),
    when: { kind: "equals", of: { from: "input", path: "source.kind" }, value: "approved-ocr" } }, [], ({ input }) => {
    if (!("approval" in input)) throw new Error("Approved signer input is required for OCR authentication.");
    return { approval: input.approval, record: input.record };
  });
  const witness = author.task(entries.task("crm-witness", CrmReadOathWitness, { replay: "always-rerun" }), [approved], ({ input }) => ({
    emplId: input.emplId, ...(input.expectedName === undefined ? {} : { expectedName: input.expectedName }),
  }));
  const plan = author.task(entries.task("signature-plan", ReadOathSignaturePlan, { replay: "always-rerun" }), [approved, witness], ({ input, outputs }) =>
    ({ signer: input, witness: outputs["crm-witness"] }));
  return { approved, witness, plan, steps: [[CRM_WITNESS_STEP, [approved, witness, plan]]] as const };
}

export const crmWitnessDefinition = defineStep({ group: CRM_WITNESS_STEP, build: buildCrmWitness,
  proof: { id: "oath-signature-crm-witness", order: 68,
    build: (parent: WorkflowDefinition<typeof OathSignatureInputSchema>) => ({ ...inheritStepProof(parent), code: "osw", label: CRM_WITNESS_STEP.label,
      summary: "Authenticates the signer and verifies one CRM onboarding witness timestamp without opening UCPath.",
      steps: (author: WorkflowAuthor<typeof OathSignatureInputSchema>) => {
        const crm = buildCrmWitness(author);
        return { steps: crm.steps, result: author.result(ReadOathSignaturePlan.output, [crm.plan], ({ outputs }) => outputs["signature-plan"]) };
      } }),
  },
});
