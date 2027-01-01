import { z } from "zod";
import { taskId, EidSchema } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";

export const TransactionEmployeeInput = z.strictObject({ transactionNumber: z.string().regex(/^T\d{4,}$/u) });
export const TransactionEmployeeResult = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("not-found"), transactionNumber: TransactionEmployeeInput.shape.transactionNumber }),
  z.strictObject({ state: z.literal("found"), transactionNumber: TransactionEmployeeInput.shape.transactionNumber,
    ucpathName: z.string().min(1), emplId: EidSchema.nullable(), approvalStatus: z.string().min(1),
    effectiveDate: z.string().regex(/^\d{4}-\d{1,2}-\d{1,2}$/u) }),
]);
export const ReadTransactionEmployee = defineTaskContract({
  id: taskId("ucpath/read-transaction-employee"), title: "Read transaction employee", effect: "read",
  input: TransactionEmployeeInput, output: TransactionEmployeeResult, errorCodes: ["PROCESS_EID_TRANSACTION_UNREADABLE"],
  subject: { kind: "none", reason: "Reports the exact transaction and its sole hire name; the workflow checks the roster names" },
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" }, provenance: { default: "live" },
  scenarios: ["process-eid/transaction"],
  example: { state: "found", transactionNumber: "T009000001", ucpathName: "Jordan Sampleworker", emplId: "10000001", approvalStatus: "Approved", effectiveDate: "2026-09-28" },
});
