import { MatchProcessEidEmployee, ProcessEidRowResult } from "../../../models/workflows/process-eid-row/match-employee.js";
import { processEidNameMatch } from "../../../rules/process-eid/name-match.js";
import { defineTask } from "../../../workflow-kit/task.js";

export const matchEmployeeTask = defineTask(MatchProcessEidEmployee, {
  sessions: [],
  async run({ input: { row, lookup }, ctx }) {
    ctx.signal.throwIfAborted();
    if (lookup.transactionNumber !== row.transactionNumber) return ctx.fail("PROCESS_EID_TRANSACTION_UNREADABLE", "UCPath returned a different transaction");
    if (lookup.state === "not-found") {
      const result = ProcessEidRowResult.parse({ row, state: "not-found", emplId: null, ucpathName: "", nameMatch: "different", matchedAgainst: "none", approvalStatus: "", effectiveDate: "" });
      ctx.recordData(Object.entries(result).map(([field, value]) => ({ direction: "read" as const, field, value })));
      return result;
    }
    const match = processEidNameMatch(lookup.ucpathName, row);
    if (match.tier === "different") {
      ctx.recordData([{ direction: "read", field: "ucpathName", value: lookup.ucpathName }, { direction: "read", field: "nameMatch", value: match.tier }]);
      return ctx.fail("PROCESS_EID_NAME_MISMATCH", "Neither roster name matches UCPath");
    }
    const confirmed = match.tier === "same";
    const result = ProcessEidRowResult.parse({ row, state: !confirmed ? "unresolved" : lookup.emplId === null ? "pending" : "found",
      emplId: confirmed ? lookup.emplId : null,
      ucpathName: lookup.ucpathName, nameMatch: match.tier, matchedAgainst: confirmed ? match.matchedAgainst : "none",
      approvalStatus: lookup.approvalStatus, effectiveDate: lookup.effectiveDate });
    ctx.recordData(Object.entries(result).map(([field, value]) => ({ direction: "read" as const, field, value })));
    return result;
  },
});
