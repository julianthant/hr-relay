import { sctSelectionDigest } from "../../../rules/salary-cost-transfer/selection.js";
import { z } from "zod";
import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { payrollExample } from "../../systems/ucpath/read-sct-payroll.js";
import { UcpathJobSummarySchema } from "../../ui/ucpath-job-summary.js";
import { SctPayrollSnapshot, SctSelection } from "../../ui/ucpath-salary-cost-transfer.js";
import { SalaryCostTransferRequest } from "./input.js";

export const selectionExample = SctSelection.parse({ request: payrollExample.request, expectedName: "Lee, Jordan", payroll: payrollExample,
  selectedRows: payrollExample.rows, selectionDigest: sctSelectionDigest(payrollExample) });
export const ReadSelection = defineTaskContract({
  id: taskId("workflow:salary-cost-transfer/read-selection"), title: "Check employment and payroll", effect: "read",
  input: z.strictObject({ request: SalaryCostTransferRequest, job: UcpathJobSummarySchema, payroll: SctPayrollSnapshot }),
  output: SctSelection, errorCodes: ["INCONSISTENT_INPUTS"], example: selectionExample,
  subject: { kind: "none", reason: "Compare the requested position with this run's Job Summary and payroll observations." },
  freshness: { defaultMaxAgeMs: Infinity, defaultOverride: "forbidden" }, provenance: { default: "derived" },
  scenarios: ["salary-cost-transfer/preview"],
});
