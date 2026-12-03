import { z } from "zod";
import { EidSchema, taskId } from "../../../rules/identity/ids.js";
import { UcpathApprovalStatusSchema, UcpathTransactionReceiptSchema } from "../../ui/ucpath-ss-smart-hr.js";
import { UcpathSubmittedAtDisplaySchema } from "../../ui/ucpath-transaction-findings.js";
import { UcpathSsSmartHrSettlementDiagnosticSchema } from "../../ui/ucpath-smart-hr-termination.js";
import { defineTaskContract } from "../../task/task-contract.js";

export const UcpathExactTransactionInput = z.strictObject({
  emplId: EidSchema,
  transactionNumber: UcpathTransactionReceiptSchema,
});
export type UcpathExactTransactionInput = z.output<typeof UcpathExactTransactionInput>;

const savedStatuses = UcpathApprovalStatusSchema.extract(["Approved", "Pending", "Manually Processed"]);
const notSavedStatuses = UcpathApprovalStatusSchema.extract(["Error", "Pushed Back"]);
const savedDate = UcpathSubmittedAtDisplaySchema;
export const UcpathExactTransactionResult = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("saved"), status: savedStatuses, savedDate }),
  z.strictObject({ state: z.literal("not-saved"), status: notSavedStatuses, savedDate }),
  z.strictObject({ state: z.literal("withdrawn"), status: z.literal("Withdrawn"), savedDate }),
  z.strictObject({ state: z.literal("denied"), status: z.literal("Denied"), savedDate }),
  z.strictObject({ state: z.literal("transaction-not-found") }),
]);
export type UcpathExactTransactionResult = z.output<typeof UcpathExactTransactionResult>;

export const UcpathExactTransactionReadSchema = z.discriminatedUnion("state", [
  ...UcpathExactTransactionResult.options,
  z.strictObject({
    state: z.literal("unreadable"),
    reason: z.string().min(1),
    diagnostic: UcpathSsSmartHrSettlementDiagnosticSchema,
  }),
]);
export type UcpathExactTransactionRead = z.output<typeof UcpathExactTransactionReadSchema>;

export const UcpathReadExactTransaction = defineTaskContract({
  id: taskId("ucpath/read-exact-transaction"),
  title: "Read exact UCPath transaction",
  effect: "read",
  input: UcpathExactTransactionInput,
  output: UcpathExactTransactionResult,
  errorCodes: ["unexpected-page-state"],
  subject: { kind: "none", reason: "The read verifies the employee ID on the result row and binds its transaction number and name to the detail page." },
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" },
  provenance: { default: "live" },
  scenarios: ["ucpath-check/transaction"],
  example: { state: "saved", status: "Approved", savedDate: "06/10/26 9:12:34.123456AM" },
});
