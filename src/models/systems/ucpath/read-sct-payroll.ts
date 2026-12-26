import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { SctPayrollSnapshot } from "../../ui/ucpath-salary-cost-transfer.js";
import { SalaryCostTransferRequest, SCT_INPUT_EXAMPLE } from "../../workflows/salary-cost-transfer/input.js";

export const payrollExample = SctPayrollSnapshot.parse({
  request: SCT_INPUT_EXAMPLE, fromDate: "09/13/2026", thruDate: "11/24/2026", emplRecord: "0",
  mode: "earns-end-date", pagination: "complete", observedAt: "2026-11-24T18:00:00.000Z",
  rows: [{ rowId: "member-earned", positionNumber: SCT_INPUT_EXAMPLE.positionNumber, payEndDate: "09/26/2026", disabled: false, selected: true }],
});
export const ReadSctPayroll = defineTaskContract({
  id: taskId("ucpath/read-sct-payroll"), title: "Select payroll rows", effect: "read",
  input: SalaryCostTransferRequest, output: SctPayrollSnapshot, errorCodes: ["unexpected-page-state"],
  subject: { kind: "none", reason: "Search and select payroll without saving. Job Summary independently resolves the employee and employment record before planning." },
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" }, provenance: { default: "live" },
  scenarios: ["salary-cost-transfer/preview"], example: payrollExample,
});
