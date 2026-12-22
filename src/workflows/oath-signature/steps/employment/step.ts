import { SearchPersonOrg } from "../../../../models/systems/ucpath/search-person-org.js";
import { OathSignatureInputSchema } from "../../../../models/workflows/oath-signature/input.js";
import { ReadOathEmployment } from "../../../../models/workflows/oath-signature/read-employment.js";
import { ReadOathSignaturePlan } from "../../../../models/workflows/oath-signature/read-signature-plan.js";
import { ReadSkippedOathSignature } from "../../../../models/workflows/oath-signature/read-skipped-signature.js";
import { defineStep, defineStepEntries, inheritStepProof, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";
import { buildCrmWitness } from "../crm-witness/step.js";

const EMPLOYMENT_STEP = Object.freeze({ ...defineWorkflowStep({ key: "employment", label: "Confirm signer employment" }), system: "ucpath" as const,
  review: { pages: [{ id: "person-org", title: "Person Org Summary", mode: "Read only", nodeIds: ["signer-employment", "employment-plan"],
    lines: [
      { id: "open-employment", kind: "read", text: "Search UCPath Person Org Summary by the verified employee ID.", nodeIds: ["signer-employment"] },
      { id: "confirm-employment", kind: "check", text: "Require one exact employee ID, matching displayed name and a classified employment status.", nodeIds: ["employment-plan"] },
    ], fields: [] }], branchLabels: [
      { nodeId: "signer-route", outcome: "ready", label: "Verify employment and record date" },
      { nodeId: "signer-route", outcome: "skipped", label: "Skip the missing or unsigned CRM oath" },
    ] } as const });
const entries = defineStepEntries(EMPLOYMENT_STEP);

export function buildEmployment(
  author: WorkflowAuthor<typeof OathSignatureInputSchema>,
  crm: ReturnType<typeof buildCrmWitness>,
  downstream: readonly string[] = ["signature-profile", "signature-save"],
) {
  const route = author.branch({ step: EMPLOYMENT_STEP, id: "signer-route", label: "Choose the verified signer path",
    cases: { ready: ["signer-employment", "employment-plan", ...downstream], skipped: ["skipped-signature"] } }, [crm.plan],
  ({ outputs }) => outputs["signature-plan"].state === "ready" ? "ready" : "skipped");
  const employment = author.task(entries.task("signer-employment", SearchPersonOrg, { replay: "always-rerun" }), [crm.plan], ({ outputs }) => {
    const plan = outputs["signature-plan"];
    if (plan.state !== "ready") throw new Error("A signed CRM witness is required before opening UCPath.");
    return { kind: "by-eid" as const, emplId: plan.target.emplId };
  });
  const target = author.task(entries.task("employment-plan", ReadOathEmployment, { replay: "always-rerun" }), [crm.plan, employment], ({ outputs }) => {
    const plan = outputs["signature-plan"];
    if (plan.state !== "ready") throw new Error("A signed CRM witness is required for an employment plan.");
    return { target: plan.target, employment: outputs["signer-employment"] };
  });
  const skipped = author.task(entries.task("skipped-signature", ReadSkippedOathSignature, { replay: "always-rerun" }), [crm.plan], ({ outputs }) => {
    const plan = outputs["signature-plan"];
    if (plan.state !== "skipped") throw new Error("Only an unsigned or missing CRM oath may skip this signer.");
    return { emplId: plan.emplId, reason: plan.reason };
  });
  return { route, employment, target, skipped, steps: [[EMPLOYMENT_STEP, [route, employment, target, skipped]]] as const };
}

export const employmentDefinition = defineStep({ group: EMPLOYMENT_STEP, build: buildEmployment,
  proof: { id: "oath-signature-employment", order: 69,
    build: (parent: WorkflowDefinition<typeof OathSignatureInputSchema>) => ({ ...inheritStepProof(parent), code: "ose", label: EMPLOYMENT_STEP.label,
      summary: "Checks the CRM witness and independent UCPath employment identity without preparing an oath row.",
      steps: (author: WorkflowAuthor<typeof OathSignatureInputSchema>) => {
        const crm = buildCrmWitness(author), employment = buildEmployment(author, crm, []);
        return { steps: [...crm.steps, ...employment.steps], result: author.result(ReadOathSignaturePlan.output, [crm.plan, employment.target], ({ outputs }) =>
          outputs["signature-plan"].state === "skipped" ? outputs["signature-plan"] : { state: "ready" as const, target: outputs["employment-plan"] }) };
      } }),
  },
});
