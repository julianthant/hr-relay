import { signatureBranch } from "../../models/workflows/oath-signature/result.js";
import { ReadOathSignaturePlan } from "../../models/workflows/oath-signature/read-signature-plan.js";
import type { WorkflowPresentationSpec } from "../../workflow-kit/workflow.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../models/workflow/presentation.js";
import { OathSignatureInputSchema, OathSignatureCanonicalInput, OATH_SIGNATURE_INPUT_PARSER, OATH_SIGNATURE_TYPED_INPUT } from "../../models/workflows/oath-signature/input.js";
import { defineWorkflow } from "../../workflow-kit/workflow-definition.js";
import { defineWorkflowRole } from "../../workflow-kit/validation/module-role.js";
import { defineReferenceCheck } from "../../workflow-kit/reference-check.js";
import { crmWitnessDefinition } from "./steps/crm-witness/step.js";
import { employmentDefinition } from "./steps/employment/step.js";
import { signatureSaveDefinition } from "./steps/signature-save/step.js";

const savePreview: NonNullable<WorkflowPresentationSpec<never>["savePreview"]> = (preview, result, read) => {
  const nodeId = "signature-save";
  const branch = signatureBranch(preview, result);
  if (branch?.state === "previewed") return { nodeId, ...branch };
  if (branch?.state === "skipped") {
    const plan = ReadOathSignaturePlan.output.safeParse(read("signature-plan"));
    if (plan.success && plan.data.state === "skipped") return { nodeId, state: "skipped",
      reason: plan.data.reason === "no-crm-record" ? "No CRM record" : "Oath not signed in CRM" };
  }
  return { nodeId, state: "unavailable" };
};

export const oathSignatureWorkflow = defineWorkflow({
  id: "oath-signature", version: 1, code: "os", label: "Oath Signature", icon: "FileText", category: "documents",
  summary: "Verify each signer's CRM oath and employment, then record one exact Oath Signature date in UCPath. Dry runs prepare without saving.",
  input: OathSignatureInputSchema, canonicalInput: OathSignatureCanonicalInput, inputSubject: "eid", requiredWorkbookFields: [],
  referenceCheck: defineReferenceCheck({ key: "eid", input: { eid: "emplId" }, manual: "review-on-own-start",
    writeReview: { source: "signature-profile", before: ["signature-save"] },
    outputs: { "signature-profile": { eid: "profile.emplId", fullName: "profile.displayedName" } } }),
  surface: { shape: "single" }, enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS,
  role: defineWorkflowRole({ kind: "composition" }),
  capabilities: { review: false, editData: false, requiresInquiryReceipt: "delegated" },
  identity: { matchKey: input => input.signatureDate === undefined ? `${input.emplId}:crm-witness` : `${input.emplId}:${input.signatureDate}` },
  presentation: { hideSubject: true, savePreview, title: input => input.emplId, subtitle: () => "Oath Signature date" },
  surfaces: { inputRun: { placeholder: "Separate Employee IDs with semicolons", parser: OATH_SIGNATURE_INPUT_PARSER, typedInput: OATH_SIGNATURE_TYPED_INPUT } },
  details: [
    { key: "employee-id", label: "EID", source: { nodeId: "signature-profile", fieldPath: "profile.emplId" }, display: "eid", queue: { order: 1 } },
    { key: "result", label: "Result", source: { kind: "result", fieldPath: "disposition" }, display: "text" },
  ],
  scenarios: ["oath-signature/reference-check", "oath-signature/crm", "oath-signature/saved", "oath-signature/existing", "oath-signature/conflict", "oath-signature/dry-run", "oath-signature/unknown"],
  nodePurposes: [
    { nodeId: "approved-signer", purpose: "Authenticate the exact released OCR signer and native parent lineage before reading HR systems." },
    { nodeId: "crm-witness", purpose: "Find one exact CRM employee and read the authoritative new-hire-signed transition and employment date." },
    { nodeId: "signature-plan", purpose: "Resolve the supplied or CRM date without substituting today's date." },
    { nodeId: "signer-route", purpose: "Skip UCPath when CRM has no matching record or signed oath." },
    { nodeId: "skipped-signature", purpose: "Record the missing CRM record or unsigned oath as this signer's explicit skipped outcome." },
    { nodeId: "signer-employment", purpose: "Read independent UCPath employment and displayed identity." },
    { nodeId: "employment-plan", purpose: "Refuse ambiguous, mismatched or unclassified employment." },
    { nodeId: "signature-profile", purpose: "Read the exact profile's complete existing date set." },
    { nodeId: "signature-save", purpose: "Probe exact presence, stage the date, save once and verify the persisted employee/date effect." },
  ],
  steps: author => {
    const crm = crmWitnessDefinition.build(author), employment = employmentDefinition.build(author, crm), save = signatureSaveDefinition.build(author, crm, employment);
    return { steps: [...crm.steps, ...employment.steps, ...save.steps], result: save.result };
  },
});
