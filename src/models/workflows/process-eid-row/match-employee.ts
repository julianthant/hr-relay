import { z } from "zod";
import { processEidNameMatch } from "../../../rules/process-eid/name-match.js";
import { NameSimilarityTierSchema } from "../../../rules/matching/name-match.js";
import { taskId, EidSchema } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { TransactionEmployeeResult } from "../../systems/ucpath/read-transaction-employee.js";
import { ProcessEidRowInput, PROCESS_EID_ROW_EXAMPLE } from "./input.js";

const observation = z.strictObject({
  row: ProcessEidRowInput, ucpathName: z.string(), approvalStatus: z.string(), effectiveDate: z.string(),
});
const exact = observation.extend({ nameMatch: z.literal("same"), matchedAgainst: z.enum(["lived", "legal"]) });
export const ProcessEidRowResult = z.discriminatedUnion("state", [
  exact.extend({ state: z.literal("found"), emplId: EidSchema }),
  exact.extend({ state: z.literal("pending"), emplId: z.null() }),
  observation.extend({ state: z.literal("not-found"), emplId: z.null(), nameMatch: z.literal("different"), matchedAgainst: z.literal("none") }),
  observation.extend({ state: z.literal("unresolved"), emplId: z.null(), nameMatch: NameSimilarityTierSchema.exclude(["same"]), matchedAgainst: z.literal("none") }),
]).refine(result => {
  if (result.state !== "found") return true;
  const match = processEidNameMatch(result.ucpathName, result.row);
  return result.row.conflictRows.length === 0 && match.tier === "same" && match.matchedAgainst === result.matchedAgainst;
});
export const MatchProcessEidEmployee = defineTaskContract({
  id: taskId("workflow:process-eid-row/match-employee"), title: "Match both roster names", effect: "read",
  input: z.strictObject({ row: ProcessEidRowInput, lookup: TransactionEmployeeResult }), output: ProcessEidRowResult,
  errorCodes: ["PROCESS_EID_TRANSACTION_UNREADABLE"],
  subject: { kind: "none", reason: "Derives a read-only employee ID result with roster name proof; grants no write authority" },
  freshness: { defaultMaxAgeMs: Number.POSITIVE_INFINITY, defaultOverride: "forbidden" }, provenance: { default: "derived" },
  scenarios: ["process-eid/match", "process-eid/mismatch"], example: { row: PROCESS_EID_ROW_EXAMPLE,
    state: "found", emplId: "10000001", ucpathName: "Jordan Sampleworker", nameMatch: "same", matchedAgainst: "lived", approvalStatus: "Approved", effectiveDate: "2026-09-28" },
});
