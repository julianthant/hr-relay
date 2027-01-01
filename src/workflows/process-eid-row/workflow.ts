import { STANDARD_WORKFLOW_ACTIONS } from "../../models/workflow/presentation.js";
import { ProcessEidRowInput, ProcessEidRowCanonicalInput } from "../../models/workflows/process-eid-row/input.js";
import { defineWorkflowRole } from "../../workflow-kit/validation/module-role.js";
import { defineWorkflow } from "../../workflow-kit/workflow-definition.js";
import { processEidLookupDefinition } from "./steps/lookup/step.js";

export const processEidRowWorkflow = defineWorkflow({
  id: "process-eid-row", version: 1, code: "ep", label: "Process EID row", icon: "Search", category: "search",
  summary: "Read one exact transaction and report its employee ID only when a roster spelling matches.",
  requiredWorkbookFields: [], input: ProcessEidRowInput, canonicalInput: ProcessEidRowCanonicalInput,
  inputSubject: "name", surface: { shape: "operation-member" }, enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS,
  role: defineWorkflowRole({ kind: "composition" }), capabilities: { review: false, editData: false },
  scenarios: ["process-eid/match", "process-eid/mismatch", "process-eid/transaction", "process-eid/duplicate"],
  identity: { matchKey: row => JSON.stringify([row.sourceDigest, row.sheetId, row.rowId, row.transactionNumber]) },
  presentation: { title: row => `Roster row ${String(row.sourceOrder)}`, subtitle: row => row.sheet },
  outcomeProjection: { fieldPath: "state", cases: [
    { value: "found", label: "Found", tone: "success" }, { value: "pending", label: "Pending", tone: "warning" },
    { value: "unresolved", label: "Check name", tone: "warning" },
    { value: "not-found", label: "Not found", tone: "neutral" },
  ] },
  details: [
    { key: "eid", label: "Employee ID", source: { kind: "result", fieldPath: "emplId" }, display: "text" },
    { key: "name-match", label: "Name match", source: { kind: "result", fieldPath: "nameMatch" }, display: "text" },
    { key: "transaction", label: "Transaction", source: { kind: "result", fieldPath: "row.transactionNumber" }, display: "text" },
    { key: "row", label: "Source order", source: { kind: "result", fieldPath: "row.sourceOrder" }, display: "text" },
  ], verdicts: [], surfaces: {}, steps: processEidLookupDefinition.build,
});
