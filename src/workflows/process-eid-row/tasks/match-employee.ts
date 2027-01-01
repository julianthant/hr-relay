import { MatchProcessEidEmployee, ProcessEidRowResult } from "../../../models/workflows/process-eid-row/match-employee.js";
import { processEidNameMatch } from "../../../rules/process-eid/name-match.js";
import { defineTask } from "../../../workflow-kit/task.js";

export const matchEmployeeTask = defineTask(MatchProcessEidEmployee, {
  sessions: [],
  async run({ input: { row, lookup }, ctx }) {
    ctx.signal.throwIfAborted();
    if (lookup.transactionNumber !== row.transactionNumber) return ctx.fail("PROCESS_EID_TRANSACTION_UNREADABLE", "UCPath returned a different transaction. No employee ID was assigned.");
    const match = lookup.state === "found" ? processEidNameMatch(lookup.ucpathName, row) : undefined;
    const result = ProcessEidRowResult.parse(lookup.state === "not-found"
      ? { row, state: "not-found", emplId: null, ucpathName: "", nameMatch: "different", matchedAgainst: "none", approvalStatus: "", effectiveDate: "" }
      : { row, ucpathName: lookup.ucpathName, approvalStatus: lookup.approvalStatus, effectiveDate: lookup.effectiveDate,
        ...(match?.tier === "same"
          ? { state: lookup.emplId === null ? "pending" : "found", emplId: lookup.emplId, nameMatch: "same", matchedAgainst: match.matchedAgainst }
          : { state: "unresolved", emplId: null, nameMatch: match?.tier, matchedAgainst: "none" }) });
    ctx.recordData(Object.entries(result).map(([field, value]) => ({ direction: "read" as const, field, value })));
    return result;
  },
});
