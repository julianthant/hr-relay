import { UcpathReadOathProfile } from "../../../../models/systems/ucpath/read-oath-profile.js";
import { UcpathStageOathSignature } from "../../../../models/systems/ucpath/stage-oath-signature.js";
import { UcpathSaveOathSignature } from "../../../../models/systems/ucpath/save-oath-signature.js";
import { OathSignatureInputSchema } from "../../../../models/workflows/oath-signature/input.js";
import { OathSignatureResultSchema } from "../../../../models/workflows/oath-signature/result.js";
import type { StepManualDeclaration } from "../../../../models/workflow/step-omission.js";
import { defineStep, defineStepEntries, inheritStepProof, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";
import { buildCrmWitness } from "../crm-witness/step.js";
import { buildEmployment } from "../employment/step.js";

const manual: StepManualDeclaration = { off: "manual", form: { fields: [] }, produces: {}, skips: ["signature-profile", "signature-save"], skipsGatesAndTransactions: true };
export const SIGNATURE_SAVE_STEP = Object.freeze({ ...defineWorkflowStep({ key: "signature-save", label: "Save Oath Signature date" }), system: "ucpath" as const,
  manual,
  operatorFields: [{ label: "Employee ID", sources: [{ nodeId: "signature-profile", kind: "output", fieldPath: "profile.emplId" }] }] as const,
  review: { pages: [{ id: "person-profile", title: "Person Profile", mode: "Fill form", nodeIds: ["signature-profile", "signature-save"],
    lines: [
      { id: "read-dates", kind: "read", text: "Open the exact employee's Person Profile and read every displayed Oath Signature date.", nodeIds: ["signature-profile"] },
      { id: "probe-effect", kind: "check", text: "Accept one existing exact date. Stop on duplicate or conflicting dates and require an explicit empty state before adding.", nodeIds: ["signature-save"] },
      { id: "stage-date", kind: "action", text: "Add the approved date and read it back before Save.", nodeIds: ["signature-save"] },
      { id: "save-date", kind: "click", target: "Save", nodeIds: ["signature-save"] },
    ], fields: [{ id: "employee-id", operatorField: "Employee ID", source: { origin: "UCPath Person Profile", detail: "The employee ID displayed independently of the search field.", chain: [] } },
    { id: "signature-date", label: "Signature date", example: "11/01/2026", transactionFields: [{ nodeId: "signature-save", kind: "input", fieldPath: "signatureDate" }], source: { origin: "Verified signer plan",
      detail: "The supplied date or CRM witness date, bound to the displayed employee and verified employment.", chain: [] } }] }], branchLabels: [] } as const });
const entries = defineStepEntries(SIGNATURE_SAVE_STEP);

function buildSignatureSave(author: WorkflowAuthor<typeof OathSignatureInputSchema>, crm: ReturnType<typeof buildCrmWitness>, employment: ReturnType<typeof buildEmployment>) {
  const profile = author.task(entries.task("signature-profile", UcpathReadOathProfile, { replay: "always-rerun" }), [employment.target], ({ outputs }) => {
    const { emplId, expectedName } = outputs["employment-plan"];
    return { emplId, expectedName };
  });
  const saved = author.transaction(entries.transaction("signature-save", { label: SIGNATURE_SAVE_STEP.label,
    prepare: UcpathStageOathSignature, commit: UcpathSaveOathSignature, dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 45_000 }), [employment.target, profile], {
    prepareBind: ({ outputs }) => outputs["employment-plan"], commitBind: ({ outputs }) => outputs["employment-plan"],
  });
  return { profile, saved, steps: [[SIGNATURE_SAVE_STEP, [profile, saved]]] as const,
    result: author.result(OathSignatureResultSchema, [crm.plan, saved, employment.skipped], ({ input, outputs, dryRun }) => {
      const plan = outputs["signature-plan"];
      if (plan.state === "skipped") return outputs["skipped-signature"];
      if (dryRun !== undefined) return { disposition: "preview" as const, emplId: plan.target.emplId, signatureDate: plan.target.signatureDate };
      const effect = outputs["signature-save"];
      return effect === undefined ? { disposition: "omitted" as const, emplId: input.emplId, step: "signature-save" as const }
        : { disposition: effect.disposition, emplId: effect.output.proof.emplId, signatureDate: effect.output.proof.signatureDate, proof: effect.output.proof };
    }) };
}

export const signatureSaveDefinition = defineStep({ group: SIGNATURE_SAVE_STEP, build: buildSignatureSave,
  proof: { id: "oath-signature-signature-save", order: 70,
    build: (parent: WorkflowDefinition<typeof OathSignatureInputSchema>) => ({ ...inheritStepProof(parent), code: "oss", label: SIGNATURE_SAVE_STEP.label,
      summary: "Verifies the signer and employment, prepares the exact Oath Signature date and verifies any protected Save by reopening the profile.",
      steps: (author: WorkflowAuthor<typeof OathSignatureInputSchema>) => {
        const crm = buildCrmWitness(author), employment = buildEmployment(author, crm), save = buildSignatureSave(author, crm, employment);
        return { steps: [...crm.steps, ...employment.steps, ...save.steps], result: save.result };
      } }),
  },
});
