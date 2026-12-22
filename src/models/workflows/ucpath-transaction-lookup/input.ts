import { z } from "zod";
import { UcpathTransactionSearchInput } from "../../systems/ucpath/search-transactions.js";
import type { InputRunSurface } from "../../workflow/ingress.js";

const example = "10000001 T1234567 | status=Pending | action=TER | from=2026-07-01";
const filterNames = new Set(["status", "action", "from", "through"]);

const searchText = z.string().trim().min(1).max(400).transform((text, ctx) => {
  const [subject = "", ...filters] = text.split("|");
  const [emplId, transactionNumber, ...extra] = subject.trim().split(/\s+/u);
  const query: Record<string, string> = { source: "smart-hr", emplId: emplId ?? "" };
  if (transactionNumber !== undefined) query.transactionNumber = transactionNumber;
  if (extra.length > 0) {
    ctx.addIssue({ code: "custom", message: "Enter an employee ID and optionally one transaction number." });
    return z.NEVER;
  }
  for (const filter of filters) {
    const [name = "", value, ...rest] = filter.split("=").map(part => part.trim());
    if (!filterNames.has(name) || value === undefined || value === "" || rest.length > 0 || Object.hasOwn(query, name)) {
      ctx.addIssue({ code: "custom", message: "Use each of status, action, from, and through at most once with a value." });
      return z.NEVER;
    }
    query[name] = value;
  }
  return query;
});

const textLookup = z.strictObject({ emplId: searchText }).transform(({ emplId }): unknown => emplId).pipe(UcpathTransactionSearchInput);

function textSubmission(value: unknown) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === 1 && "emplId" in value;
}

function lookupTextError(issue: z.core.$ZodRawIssue) {
  if (issue.code !== "invalid_union" || !textSubmission(issue.input) || !("errors" in issue)) return undefined;
  const textIssues = issue.errors[1] ?? [];
  return textIssues.find(entry => entry.code === "custom")?.message ?? textIssues[0]?.message;
}

export const UcpathTransactionLookupInput = z.union([
  UcpathTransactionSearchInput, textLookup,
], { error: lookupTextError });
export type UcpathTransactionLookupInput = z.output<typeof UcpathTransactionSearchInput>;

export const ucpathTransactionLookupExample = { emplId: example };
export const ucpathTransactionLookupReviewExample = {
  emplId: "10000001", transactionNumber: "T1234567", status: "Pending", action: "TER",
  from: "2026-07-01", through: "2026-07-31",
} as const;

export const ucpathTransactionLookupSurface = {
  placeholder: "Employee ID [T-number] | status=Pending | action=TER | from=YYYY-MM-DD | through=YYYY-MM-DD",
  parser: { split: { kind: "whole-text" }, rules: [{ when: { kind: "otherwise" }, emit: "emplId" }] },
  examples: [
    { key: "employee", label: "Find employee transactions", text: "10000001", note: "Reads the employee’s SS Smart HR transactions." },
    { key: "exact", label: "Find a transaction", text: "10000001 T1234567", note: "Matches the exact transaction number for the employee." },
    { key: "filtered", label: "Filter transactions", text: example, note: "Use approval status, action, or inclusive start-date bounds." },
  ],
} satisfies InputRunSurface;
