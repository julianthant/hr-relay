import type { z } from "zod";
import {
  UcpathSearchTransactions, UcpathTransactionSearchFilterSchema, ucpathUnsupportedApprovalStatusScan,
} from "../../../../models/systems/ucpath/search-transactions.js";
import { isUcpathTerminationAction } from "../../../../models/ui/ucpath-termination-transactions.js";
import { UcpathTransactionFindingsSchema } from "../../../../models/ui/ucpath-transaction-findings.js";
import { parseUsDateFact } from "../../../../models/workflow/omission-facts.js";

type Input = z.output<typeof UcpathSearchTransactions.input>;
type Result = z.output<typeof UcpathSearchTransactions.output>;
type Scan = z.output<typeof UcpathTransactionFindingsSchema>;
type Row = Extract<Scan, { state: "read" }>["rows"][number];
type Filter = z.output<typeof UcpathTransactionSearchFilterSchema>;

const FILTERS = UcpathTransactionSearchFilterSchema.options;

function appliedFilters(input: Input): Filter[] {
  return FILTERS.filter(filter => input[filter] !== undefined);
}

function actionMatches(filter: string, action: string) {
  return (isUcpathTerminationAction(filter) && isUcpathTerminationAction(action))
    || filter.toLowerCase() === action.toLowerCase();
}

function withinDateRange(input: Input, date: string) {
  return (input.from === undefined || date >= input.from) && (input.through === undefined || date <= input.through);
}

function excludedBy(filter: Filter, input: Input, row: Row) {
  if (filter === "transactionNumber") return input.transactionNumber !== row.transactionId;
  if (filter === "status") return input.status !== row.approvalStatus;
  if (filter === "action") return input.action === undefined || !actionMatches(input.action, row.action);
  const date = parseUsDateFact(row.startDate);
  if (date === undefined) return false;
  if (filter === "from") return input.from !== undefined && date < input.from;
  return input.through !== undefined && date > input.through;
}

function matches(input: Input, row: Row) {
  return FILTERS.every(filter => input[filter] === undefined || !excludedBy(filter, input, row));
}

function scopeOf(input: Input, rows: readonly Row[]) {
  const applied = appliedFilters(input);
  return {
    scannedRowCount: rows.length, appliedFilters: applied,
    excludedByFilter: applied.map(filter => ({
      filter, excludedCount: rows.filter(row => excludedBy(filter, input, row)).length,
    })),
  };
}

function unmatchedAction(input: Input, rows: readonly Row[]) {
  const action = input.action;
  return action !== undefined && !isUcpathTerminationAction(action) && rows.length > 0
    && rows.every(row => !actionMatches(action, row.action));
}

function unknown(input: Input, scan: Scan, reason: Extract<Result, { state: "unknown" }>["reason"]): Result {
  return { source: input.source, emplId: input.emplId, observedAt: scan.observedAt, state: "unknown", reason,
    checkInUcpath: reason === "unsupported-status" && input.transactionNumber !== undefined };
}

export function lookupSearchTransactions(input: Input, scan: Scan): Result {
  const observed = { source: input.source, emplId: input.emplId, observedAt: scan.observedAt };
  if (scan.emplId !== input.emplId) return unknown(input, scan, "subject-mismatch");
  if (scan.state === "unreadable") {
    return unknown(input, scan, scan.reason.includes(ucpathUnsupportedApprovalStatusScan) ? "unsupported-status" : "unreadable");
  }
  if (scan.completeness.state === "incomplete") return unknown(input, scan, "search-cap");
  if (unmatchedAction(input, scan.rows)) return unknown(input, scan, "action-label-unmatched");
  const rows: Extract<Result, { state: "matched" }>["rows"] = [];
  for (const { transactionId, approvalStatus, action, startDate, submittedAt } of scan.rows.filter(row => matches(input, row))) {
    if (input.from !== undefined || input.through !== undefined) {
      const date = parseUsDateFact(startDate);
      if (date === undefined) return unknown(input, scan, "invalid-start-date");
      if (!withinDateRange(input, date)) continue;
    }
    rows.push({ transactionId, approvalStatus, action, startDate, submittedAt });
  }
  const scoped = { ...observed, ...scopeOf(input, scan.rows) };
  if (rows.length > 0) return { ...scoped, state: "matched", rows };
  return scoped.appliedFilters.length === 0
    ? { ...scoped, state: "no-match", rows: [] }
    : { ...scoped, state: "filtered-no-match", rows: [] };
}
