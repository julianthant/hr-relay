import type { z } from "zod";
import { UcpathSearchTransactions } from "../../../../models/systems/ucpath/search-transactions.js";
import { UcpathTransactionFindingsSchema } from "../../../../models/ui/ucpath-transaction-findings.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";
import { lookupSearchTransactions } from "./search-transactions-match.js";

type Result = z.output<typeof UcpathSearchTransactions.output>;

function recordedLookup(result: Result) {
  const observed = [
    { direction: "read" as const, field: "source", value: result.source },
    { direction: "read" as const, field: "emplId", value: result.emplId },
    { direction: "read" as const, field: "observedAt", value: result.observedAt },
    { direction: "read" as const, field: "state", value: result.state },
  ];
  if (result.state === "unknown") {
    return [...observed,
      { direction: "read" as const, field: "reason", value: result.reason },
      { direction: "read" as const, field: "checkInUcpath", value: result.checkInUcpath }];
  }
  return [...observed,
    { direction: "read" as const, field: "scannedRowCount", value: result.scannedRowCount },
    { direction: "read" as const, field: "appliedFilters", value: result.appliedFilters },
    { direction: "read" as const, field: "excludedByFilter", value: result.excludedByFilter },
    { direction: "read" as const, field: "rows", value: result.rows }];
}

export const searchTransactionsTask = defineTask(ucpathDriver, UcpathSearchTransactions, {
  sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    const scan = UcpathTransactionFindingsSchema.parse(await ctx.driver.readTransactionFindings({ emplId: input.emplId }));
    const result = lookupSearchTransactions(input, scan);
    ctx.recordData(recordedLookup(result));
    return result;
  },
});
