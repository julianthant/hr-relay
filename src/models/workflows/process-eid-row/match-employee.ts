import { z } from "zod";
import { processEidNameMatch } from "../../../rules/process-eid/name-match.js";
import { NameSimilarityTierSchema } from "../../../rules/matching/name-match.js";
import { taskId, EidSchema } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { TransactionEmployeeResult } from "../../systems/ucpath/read-transaction-employee.js";
import { ProcessEidRowInput, PROCESS_EID_ROW_EXAMPLE } from "./input.js";

export const ProcessEidRowResult = z.strictObject({
  row: ProcessEidRowInput, state: z.enum(["found", "pending", "not-found", "unresolved"]), emplId: EidSchema.nullable(),
  ucpathName: z.string(), nameMatch: NameSimilarityTierSchema, matchedAgainst: z.enum(["lived", "legal", "none"]),
  approvalStatus: z.string(), effectiveDate: z.string(),
}).refine(result => {
  if ((result.state === "found") !== (result.emplId !== null)) return false;
  const match = processEidNameMatch(result.ucpathName, result.row);
  if (result.nameMatch !== match.tier) return false;
  if (result.state === "not-found") return result.ucpathName === "" && result.matchedAgainst === "none";
  if (result.state === "unresolved") return match.tier === "similar" && result.matchedAgainst === "none";
  return match.tier === "same" && result.matchedAgainst === match.matchedAgainst;
});
export const MatchProcessEidEmployee = defineTaskContract({
  id: taskId("workflow:process-eid-row/match-employee"), title: "Match both roster names", effect: "read",
  input: z.strictObject({ row: ProcessEidRowInput, lookup: TransactionEmployeeResult }), output: ProcessEidRowResult,
  errorCodes: ["PROCESS_EID_NAME_MISMATCH", "PROCESS_EID_TRANSACTION_UNREADABLE"],
  subject: { kind: "none", reason: "Derives a read-only employee ID result with roster name proof; grants no write authority" },
  freshness: { defaultMaxAgeMs: Number.POSITIVE_INFINITY, defaultOverride: "forbidden" }, provenance: { default: "derived" },
  scenarios: ["process-eid/match", "process-eid/mismatch"], example: { row: PROCESS_EID_ROW_EXAMPLE,
    state: "pending", emplId: null, ucpathName: "Jordan Sampleworker", nameMatch: "same", matchedAgainst: "lived", approvalStatus: "Pending", effectiveDate: "2026-09-28" },
});
