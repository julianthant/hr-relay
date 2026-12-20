import { MatchProcessEidEmployee, ProcessEidRowResult } from "../../../models/workflows/process-eid-row/match-employee.js";
import { processEidNameMatch } from "../../../rules/process-eid/name-match.js";
import { defineTask } from "../../../workflow-kit/task.js";

export const matchEmployeeTask = defineTask(MatchProcessEidEmployee, {
  sessions: [],
  async run({ input: { row, lookup }, ctx }) {
    ctx.signal.throwIfAborted();
    if (lookup.transactionNumber !== row.transactionNumber) return ctx.fail("PROCESS_EID_TRANSACTION_UNREADABLE", "UCPath returned a different transaction. No employee ID was assigned.");
    if (lookup.state === "not-found") {
      const result = ProcessEidRowResult.parse({ row, state: "not-found", emplId: null, ucpathName: "", nameMatch: "different", matchedAgainst: "none", approvalStatus: "", effectiveDate: "" });
      ctx.recordData(Object.entries(result).map(([field, value]) => ({ direction: "read" as const, field, value })));
      return result;
    }
    const match = processEidNameMatch(lookup.ucpathName, row);
    if (match.tier === "different") {
      ctx.recordData([{ direction: "read", field: "ucpathName", value: lookup.ucpathName }, { direction: "read", field: "nameMatch", value: match.tier }]);
      return ctx.fail("PROCESS_EID_NAME_MISMATCH", "The UCPath transaction name matches neither roster spelling. No employee ID was assigned.");
    }
    const result = ProcessEidRowResult.parse({ row, state: lookup.emplId === null ? "pending" : "found", emplId: lookup.emplId,
      ucpathName: lookup.ucpathName, nameMatch: match.tier, matchedAgainst: match.matchedAgainst,
      approvalStatus: lookup.approvalStatus, effectiveDate: lookup.effectiveDate });
    ctx.recordData(Object.entries(result).map(([field, value]) => ({ direction: "read" as const, field, value })));
    return result;
  },
});
