import { STANDARD_WORKFLOW_ACTIONS } from "../../models/workflow/presentation.js";
import { ProcessEidInput, ProcessEidCanonicalInput } from "../../models/workflows/process-eid/input.js";
import { PROCESS_EID_ROSTER_TYPE, PROCESS_EID_ROSTER_FIELDS } from "../../models/workflows/process-eid/roster.js";
import { defineWorkflowRole } from "../../workflow-kit/validation/module-role.js";
import { defineWorkflow } from "../../workflow-kit/workflow-definition.js";
import { processEidRosterDefinition } from "./steps/roster/step.js";

export const processEidWorkflow = defineWorkflow({
  id: "process-eid", version: 1, code: "pe", label: "Process EID", icon: "Search", category: "search",
  summary: "Read selected saved onboarding worksheets and look up missing employee IDs by exact UCPath transaction, without writing to either source.",
  requiredWorkbookFields: [...PROCESS_EID_ROSTER_FIELDS],
  workbookReference: { id: PROCESS_EID_ROSTER_TYPE, keyFieldId: "transactionNumber", mode: "all", writableFields: [], optionalFields: ["fullName"] }, input: ProcessEidInput, canonicalInput: ProcessEidCanonicalInput,
  inputSubject: "none", surface: { shape: "operation" }, enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS,
  role: defineWorkflowRole({ kind: "composition" }), capabilities: { review: false, editData: false },
  scenarios: ["process-eid/roster"],
  identity: { matchKey: input => JSON.stringify(input.roster === undefined ? []
    : [...input.roster.rows, ...input.roster.skipped].map(row => [row.sourceDigest, row.sheetId, row.rowId])) },
  presentation: { title: () => "Onboarding roster", subtitle: () => "Read-only employee ID lookup" },
  surfaces: { inputRun: { worksheetInput: ProcessEidInput.shape.source.value, placeholder: "Choose saved onboarding worksheets",
    parser: { split: { kind: "whole-text" }, rules: [{ when: { kind: "otherwise" }, emit: "source" }] },
    examples: [{ key: "roster", label: "Local roster", text: "roster", note: "Reads a roster without changing it" }],
  } }, details: [], verdicts: [], steps: processEidRosterDefinition.build,
});
