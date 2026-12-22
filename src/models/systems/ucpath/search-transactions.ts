import { z } from "zod";
import { EidSchema, IsoInstantSchema, taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { UcpathExactTransactionInput } from "./read-exact-transaction.js";
import { UcpathApprovalStatusSchema } from "../../ui/ucpath-ss-smart-hr.js";
import { UcpathTransactionFindingSchema } from "../../ui/ucpath-transaction-findings.js";

const source = z.literal("smart-hr");

export const UcpathTransactionSearchInput = UcpathExactTransactionInput.partial({ transactionNumber: true }).extend({
  source,
  status: UcpathApprovalStatusSchema.optional(),
  action: z.string().min(1).max(80).optional(),
  from: z.iso.date().optional(),
  through: z.iso.date().optional(),
}).refine(({ from, through }) => from === undefined || through === undefined || from <= through,
  { path: ["through"], message: "The end date must be on or after the start date." });

const row = UcpathTransactionFindingSchema.omit({ emplId: true, displayedName: true, detailVerified: true });
const observation = { source, emplId: EidSchema, observedAt: IsoInstantSchema };
const result = z.discriminatedUnion("state", [
  z.strictObject({ ...observation, state: z.literal("matched"), rows: z.array(row).min(1).max(299) }),
  z.strictObject({ ...observation, state: z.literal("no-match"), rows: z.tuple([]) }),
  z.strictObject({ ...observation, state: z.literal("unknown"),
    reason: z.enum(["unreadable", "search-cap", "subject-mismatch", "invalid-start-date"]) }),
]);

export const UcpathSearchTransactions = defineTaskContract({
  id: taskId("ucpath/search-transactions"),
  title: "Search SS Smart HR transactions",
  effect: "read",
  input: UcpathTransactionSearchInput,
  output: result,
  errorCodes: ["ucpath-unavailable"],
  subject: { kind: "none", reason: "The SS Smart HR reader verifies the employee ID on each result row and binds the transaction number and name to its detail." },
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" },
  provenance: { default: "live" },
  scenarios: ["ucpath-transaction-lookup/search"],
  example: {
    source: "smart-hr", emplId: EidSchema.parse("10000001"), observedAt: "2026-07-01T18:00:00.000Z",
    state: "matched", rows: [{
      transactionId: "T1234567", approvalStatus: "Pending", action: "TER",
      startDate: "07/01/2026", submittedAt: "06/30/26 9:12:34.123456AM",
    }],
  },
});
