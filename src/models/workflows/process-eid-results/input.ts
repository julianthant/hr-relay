import { defineCanonicalInput } from "../../workflow/canonical-input.js";
import { WorkflowWorkbookCommandSchema } from "../../processing/workbooks/read-result.js";
export const ProcessEidResultsInput = WorkflowWorkbookCommandSchema.options[0];
export const PROCESS_EID_RESULTS_EXAMPLE = { name: "Process EID results", table: { name: "Employee IDs", columns: ["Result"], rows: [{ id: "fixture-row", values: ["pending"] }] } };
export const ProcessEidResultsCanonicalInput = defineCanonicalInput(ProcessEidResultsInput, ProcessEidResultsInput, [PROCESS_EID_RESULTS_EXAMPLE]);
