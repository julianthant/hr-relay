import { CANONICAL_FIELDS } from "../../models/fields/registry.js";
import { defineIntakeProjection } from "../../models/intake/projection.js";
import { OnbaseLookupDocuments } from "../../models/systems/onbase/read-documents.js";
import { OnbaseLookupInput, onbaseLookupCanonicalInput, onbaseLookupInputSurface } from "../../models/workflows/onbase-lookup/input.js";
import { defineReferenceCheck } from "../../workflow-kit/reference-check.js";
import { defineWorkflowRole } from "../../workflow-kit/validation/module-role.js";
import { defineWorkflow } from "../../workflow-kit/workflow-definition.js";
import { onbaseLookupStep } from "./steps/lookup/step.js";

export const onbaseLookupWorkflow = defineWorkflow({
  id: "onbase-lookup",
  version: 1,
  code: "ol",
  label: "OnBase Document Lookup",
  summary: "Checks for Emergency Contact documents of that document type by employee ID or mapped roster. Presence search uses the employee and document type. " +
    "Exact-page comparison also requires Document Name EMERGENCY CONTACT INFORMATION and a PDF page digest.",
  icon: "Search",
  category: "search",
  requiredWorkbookFields: [],
  referenceCheck: defineReferenceCheck({ key: "eid", input: { eid: "emplId" }, outputs: {} }),
  input: OnbaseLookupInput,
  canonicalInput: onbaseLookupCanonicalInput,
  inputSubject: "eid",
  intake: defineIntakeProjection(OnbaseLookupInput, { emplId: CANONICAL_FIELDS.eid }),
  surface: { shape: "single" },
  enqueue: "reject-active",
  actions: { enabled: ["cancel", "delete"] },
  role: defineWorkflowRole({ kind: "composition" }),
  scenarios: OnbaseLookupDocuments.scenarios,
  identity: { matchKey: input => input.pageSha256 === undefined ? `${input.emplId}:presence` : `${input.emplId}:${input.pageSha256}` },
  presentation: { title: input => input.emplId },
  capabilities: { review: false, editData: false },
  details: [{ queueOrder: 1, key: "comparison-mode", label: "Comparison mode", source: { kind: "result", fieldPath: "comparisonMode" }, display: "text" }],
  verdicts: [],
  outcomeProjection: { fieldPath: "state", cases: [
    { value: "present", label: "Documents present", tone: "success" },
    { value: "exact-page-present", label: "Exact page found", tone: "success" },
    { value: "absent", label: "No Emergency Contact document of this type", tone: "neutral" },
    { value: "exact-page-absent", label: "No exact page match", tone: "neutral" },
    { value: "ambiguous", label: "Ambiguous exact matches", tone: "warning" },
    { value: "unknown", label: "Unavailable or incomplete", tone: "warning" },
  ] },
  surfaces: { inputRun: onbaseLookupInputSurface },
  steps: onbaseLookupStep.build,
});
