import { CompensationInput, CompensationCanonicalInput } from "../../models/workflows/comp-update/input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../models/workflow/presentation.js";
import { defineWorkflow } from "../../workflow-kit/workflow-definition.js";
import { defineWorkflowRole } from "../../workflow-kit/validation/module-role.js";
import { buildCompensationTransaction } from "./steps/transaction/step.js";

export const compensationWorkflow = defineWorkflow({ id: "comp-update", version: 1, code: "cu", label: "Compensation Update", icon: "ClipboardCheck", category: "operations",
  summary: "Verify one eligible STDT 3 job, its ten-week history and recent worked hours, for a protected increase from $18.00 to $18.25. Dry runs stop before preparing the PayPath request.",
  input: CompensationInput, canonicalInput: CompensationCanonicalInput, requiredWorkbookFields: [], inputSubject: "eid", surface: { shape: "single" },
  enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS, role: defineWorkflowRole({ kind: "composition" }),
  scenarios: ["comp-update/eligibility", "comp-update/work-history", "comp-update/transaction"],
  identity: { matchKey: input => input.emplId }, presentation: { hideSubject: true, title: input => input.emplId, subtitle: () => "PayPath compensation increase" },
  surfaces: { inputRun: { dryRunOnly: true, placeholder: "Enter one employee ID",
    parser: { split: { kind: "whole-text" }, rules: [{ when: { kind: "otherwise" }, emit: "emplId" }], unmatched: "Enter one employee ID." } } },
  details: [
    { key: "employee", label: "Employee", source: { nodeId: "save-compensation", fieldPath: "receipt.expectedName" }, display: "text" },
    { key: "record", label: "Employment record", source: { nodeId: "save-compensation", fieldPath: "receipt.emplRecord" }, display: "text" },
    { key: "position", label: "Position", source: { nodeId: "save-compensation", fieldPath: "receipt.positionNumber" }, display: "text" },
    { key: "effective-date", label: "Effective date", source: { nodeId: "compensation-eligibility", fieldPath: "effectiveDate" }, display: "text" },
    { key: "last-worked", label: "Last date worked", source: { nodeId: "work-history", fieldPath: "lastDateWorked" }, display: "text" },
    { key: "last-clock-in", label: "Last clock-in", source: { nodeId: "work-history", fieldPath: "lastClockInDate" }, display: "text" },
    { key: "transaction", label: "PayPath transaction", source: { nodeId: "save-compensation", fieldPath: "receipt.transactionId" }, display: "text" },
    { key: "request-status", label: "Request status", source: { nodeId: "save-compensation", fieldPath: "receipt.requestStatus" }, display: "text" },
  ], verdicts: [],
  steps: buildCompensationTransaction,
});
