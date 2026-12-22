import type { z } from "zod";
import { UcpathSearchTransactions } from "../../../../models/systems/ucpath/search-transactions.js";
import { UcpathTransactionFindingsSchema } from "../../../../models/ui/ucpath-transaction-findings.js";
import { parseUsDateFact } from "../../../../models/workflow/omission-facts.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";

type Input = z.output<typeof UcpathSearchTransactions.input>;
type Result = z.output<typeof UcpathSearchTransactions.output>;
type Scan = z.output<typeof UcpathTransactionFindingsSchema>;

function withinDateRange(input: Input, date: string) {
  return (input.from === undefined || date >= input.from) && (input.through === undefined || date <= input.through);
}

function matches(input: Input, row: Extract<Scan, { state: "read" }>["rows"][number]) {
  return (input.transactionNumber === undefined || input.transactionNumber === row.transactionId)
    && (input.status === undefined || input.status === row.approvalStatus)
    && (input.action === undefined || input.action.toLowerCase() === row.action.toLowerCase());
}

function lookup(input: Input, scan: Scan): Result {
  const observed = { source: input.source, emplId: input.emplId, observedAt: scan.observedAt };
  if (scan.emplId !== input.emplId) return { ...observed, state: "unknown", reason: "subject-mismatch" };
  if (scan.state === "unreadable") return { ...observed, state: "unknown", reason: "unreadable" };
  if (scan.completeness.state === "incomplete") return { ...observed, state: "unknown", reason: "search-cap" };
  const rows = [];
  for (const { transactionId, approvalStatus, action, startDate, submittedAt } of scan.rows.filter(row => matches(input, row))) {
    if (input.from !== undefined || input.through !== undefined) {
      const date = parseUsDateFact(startDate);
      if (date === undefined) return { ...observed, state: "unknown", reason: "invalid-start-date" };
      if (!withinDateRange(input, date)) continue;
    }
    rows.push({ transactionId, approvalStatus, action, startDate, submittedAt });
  }
  return rows.length === 0 ? { ...observed, state: "no-match", rows: [] } : { ...observed, state: "matched", rows };
}

export const searchTransactionsTask = defineTask(ucpathDriver, UcpathSearchTransactions, {
  sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    const scan = UcpathTransactionFindingsSchema.parse(await ctx.driver.readTransactionFindings({ emplId: input.emplId }));
    const result = lookup(input, scan);
    ctx.recordData([
      { direction: "read", field: "source", value: result.source },
      { direction: "read", field: "emplId", value: result.emplId },
      { direction: "read", field: "observedAt", value: result.observedAt },
      { direction: "read", field: "state", value: result.state },
      result.state === "unknown"
        ? { direction: "read", field: "reason", value: result.reason }
        : { direction: "read", field: "rows", value: result.rows },
    ]);
    return result;
  },
});
