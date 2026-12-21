import { z } from "zod";
import { NameSimilarityTierSchema } from "../../../rules/matching/name-match.js";
import { taskId, EidSchema } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { TransactionEmployeeResult } from "../../systems/ucpath/read-transaction-employee.js";
import { ProcessEidRowInput, PROCESS_EID_ROW_EXAMPLE } from "./input.js";

export const ProcessEidRowResult = z.strictObject({
  row: ProcessEidRowInput, state: z.enum(["found", "pending", "not-found"]), emplId: EidSchema.nullable(),
  ucpathName: z.string(), nameMatch: NameSimilarityTierSchema, matchedAgainst: z.enum(["lived", "legal", "none"]),
  approvalStatus: z.string(), effectiveDate: z.string(),
}).refine(result => result.state === "found" ? result.emplId !== null && result.nameMatch !== "different" : result.emplId === null);
export const MatchProcessEidEmployee = defineTaskContract({
  id: taskId("workflow:process-eid-row/match-employee"), title: "Match both roster names", effect: "read",
  input: z.strictObject({ row: ProcessEidRowInput, lookup: TransactionEmployeeResult }), output: ProcessEidRowResult,
  errorCodes: ["PROCESS_EID_NAME_MISMATCH", "PROCESS_EID_TRANSACTION_UNREADABLE"],
  subject: { kind: "none", reason: "Derives a read-only employee ID result with roster name proof; grants no write authority" },
  freshness: { defaultMaxAgeMs: Number.POSITIVE_INFINITY, defaultOverride: "forbidden" }, provenance: { default: "derived" },
  scenarios: ["process-eid/match", "process-eid/mismatch"], example: { row: PROCESS_EID_ROW_EXAMPLE,
    state: "found", emplId: "10000001", ucpathName: "Jordan Sampleworker", nameMatch: "same", matchedAgainst: "lived", approvalStatus: "Approved", effectiveDate: "2026-09-28" },
});
