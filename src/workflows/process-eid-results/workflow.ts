import { ProcessEidResultsInput, ProcessEidResultsCanonicalInput } from "../../models/workflows/process-eid-results/input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../models/workflow/presentation.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { defineWorkflowRole } from "../../workflow-kit/validation/module-role.js";
import { defineWorkflow } from "../../workflow-kit/workflow-definition.js";
import { processEidPublicationDefinition } from "./steps/publication/step.js";
export const processEidResultsWorkflow = defineWorkflow({
  id: "process-eid-results", version: 1, code: "er", label: "Process EID results", icon: "FileText", category: "documents",
  summary: "Retain one exact Process EID results table in a separate immutable local workbook.",
  requiredWorkbookFields: [], input: ProcessEidResultsInput, canonicalInput: ProcessEidResultsCanonicalInput,
  inputSubject: "none", surface: { shape: "operation-member" }, enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS,
  role: defineWorkflowRole({ kind: "composition" }), capabilities: { review: false, editData: false }, scenarios: ["process-eid/roster"],
  identity: { matchKey: input => sha256Hex(canonicalJsonStringify(input)) }, presentation: { title: input => input.name, subtitle: () => "Local results workbook" },
  details: [{ key: "workbook", label: "Results workbook", source: { kind: "result", fieldPath: "state" }, display: "text" }],
  verdicts: [], surfaces: {}, steps: processEidPublicationDefinition.build,
});
