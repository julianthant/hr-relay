import { z } from "zod";
import { I9ReadSection2Signer, i9LookupMatchKey } from "../../models/systems/i9/read-section2-signer.js";
import { defineCanonicalInput } from "../../models/workflow/canonical-input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../models/workflow/presentation.js";
import { I9LookupWorkflowInputSchema } from "../../models/workflows/i9-lookup/input.js";
import { defineReferenceCheck } from "../../workflow-kit/reference-check.js";
import { defineWorkflowRole } from "../../workflow-kit/validation/module-role.js";
import { defineWorkflow } from "../../workflow-kit/workflow-definition.js";
import { i9LookupStepDefinition } from "./steps/lookup/step.js";
const canonicalName = z.string().min(1).refine(value => value.trim() === value);
export const I9LookupCanonicalInput = defineCanonicalInput(I9LookupWorkflowInputSchema, I9LookupWorkflowInputSchema.extend({
  lastName: canonicalName, firstName: canonicalName, ssn: z.string().regex(/^\d{9}$/u).optional(),
}), [{ lastName: "Example", firstName: "Person" }]);
export const i9LookupWorkflow = defineWorkflow({
  id: "i9-lookup",
  requiredWorkbookFields: [],
  version: 1,
  code: "il",
  label: "I-9 Lookup",
  summary: "Finds the Section 2 authorized representative for a delegated person in I-9 Complete.",
  icon: "ShieldCheck",
  category: "search",
  referenceCheck: defineReferenceCheck({ key: "eid", input: { eid: "verifiedEid", fullName: ["firstName", "lastName"] }, reviewMissing: true, outputs: {} }),
  input: I9LookupWorkflowInputSchema,
  canonicalInput: I9LookupCanonicalInput,
  inputSubject: "name",
  surface: { shape: "single" },
  enqueue: "reject-active",
  actions: STANDARD_WORKFLOW_ACTIONS,
  surfaces: {},
  role: defineWorkflowRole({ kind: "composition" }),
  identity: { matchKey: i9LookupMatchKey },
  presentation: { title: input => `${input.lastName}, ${input.firstName}` },
  details: [
    { key: "signer-name", label: "Authorized Official Signer", source: { kind: "result", fieldPath: "signerName" }, display: "text",
      queue: { order: 2, from: [{ nodeId: "lookup", fieldPath: "signerName" }] } },
    { key: "i9-status", label: "I-9 Status", source: { kind: "result", fieldPath: "i9Status" }, display: "text",
      queue: { order: 1, from: [{ nodeId: "lookup", fieldPath: "i9Status" }], groupable: true,
        words: { signed: "Signed", unsigned: "Unsigned", historical: "Historical", "not-found": "Not found", "unable-to-access": "Unable to access" } } },
  ],
  scenarios: I9ReadSection2Signer.scenarios,
  nodePurposes: [
    { nodeId: "lookup-source", purpose: "Read the Section 2 signer from one exact-name employee profile and distinguish missing, restricted and historical records." },
    { nodeId: "lookup", purpose: "Retain the typed result of the I-9 signer task for this workflow." },
  ],
  steps: i9LookupStepDefinition.build,
});
