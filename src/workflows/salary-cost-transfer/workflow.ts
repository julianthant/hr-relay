import { STANDARD_WORKFLOW_ACTIONS } from "../../models/workflow/presentation.js";
import { SalaryCostTransferInput, SalaryCostTransferCanonicalInput } from "../../models/workflows/salary-cost-transfer/input.js";
import { defineWorkflowRole } from "../../workflow-kit/validation/module-role.js";
import { defineWorkflow } from "../../workflow-kit/workflow-definition.js";
import { transferDefinition } from "./steps/transfer/step.js";

export const salaryCostTransferWorkflow = defineWorkflow({
  id: "salary-cost-transfer", version: 1, code: "sc", label: "Salary Cost Transfer", icon: "ClipboardCheck", category: "operations",
  summary: "Select eligible UCPath payroll rows for one position from the effective date through today. Use Dry Run. Saving is blocked until Relay can independently verify the employee and draft.",
  requiredWorkbookFields: [], input: SalaryCostTransferInput, canonicalInput: SalaryCostTransferCanonicalInput, inputSubject: "eid",
  surface: { shape: "single" }, enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS,
  surfaces: { inputRun: { placeholder: "Employee ID MM/DD/YYYY Position Number, separated by commas",
    parser: { split: { kind: "delimited", delimiters: [",", ";", "\n"] }, rules: [{ when: { kind: "pattern", pattern: "non-empty" }, emit: "emplId" }],
      unmatched: "Enter an employee ID, effective date and eight-digit position number." } } },
  role: defineWorkflowRole({ kind: "composition" }), scenarios: ["salary-cost-transfer/preview", "salary-cost-transfer/submitted"],
  identity: { matchKey: input => [input.emplId, input.effectiveDate, input.positionNumber].join(":") },
  presentation: { title: input => input.emplId, subtitle: input => [input.positionNumber, input.effectiveDate].join(" · ") },
  details: [{ key: "transaction", label: "Transfer ID", source: { kind: "result", fieldPath: "transactionId" }, display: "text" }],
  verdicts: [], steps: author => transferDefinition.build(author),
});
