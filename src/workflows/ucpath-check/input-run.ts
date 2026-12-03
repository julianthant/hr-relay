import type { EntryRule, InputRunSurface } from "../../models/workflow/ingress.js";
import { ucpathCheckJobRowExample, ucpathCheckTransactionExample } from "../../models/workflows/ucpath-check/input.js";

const checkKind = (text: "job-row" | "transaction") => ({ field: "checkKind", value: { kind: "text", text } } as const);
const jobRowRule = { when: { kind: "pattern", pattern: "eid" }, emit: "emplId" } as const;
const transactionRule = {
  when: { kind: "pattern", pattern: "ucpath-transaction" }, emit: "emplId", secondCapture: "transactionNumber",
  constants: [checkKind("transaction")],
} satisfies EntryRule;
const jobRowExample = {
  key: "job-row", label: "Check a job row", text: ucpathCheckJobRowExample.emplId,
  note: "Reads job status and termination date.",
};
const transactionExample = {
  key: "transaction", label: "Check a transaction",
  text: `${ucpathCheckTransactionExample.emplId} ${ucpathCheckTransactionExample.transactionNumber}`,
  note: "Reads whether the transaction was saved, its status and the date shown as Requested in UCPath.",
};

export const ucpathCheckJobRowSurface = {
  assistantOnly: true,
  placeholder: "Enter one employee ID to check the current job row",
  parser: {
    split: { kind: "whole-text" }, rules: [jobRowRule],
    constants: [checkKind("job-row")], unmatched: "Enter one employee ID.",
  },
  examples: [jobRowExample],
} satisfies InputRunSurface;

export const ucpathCheckTransactionSurface = {
  assistantOnly: true,
  placeholder: "Enter an employee ID followed by the UCPath transaction number",
  parser: {
    split: { kind: "whole-text" }, rules: [transactionRule],
    unmatched: "Enter an employee ID followed by a UCPath transaction number (T followed by at least six digits).",
  },
  examples: [transactionExample],
} satisfies InputRunSurface;

export const ucpathCheckInputRunSurface = {
  ...ucpathCheckJobRowSurface,
  placeholder: "Enter one employee ID, or an employee ID followed by a UCPath transaction number",
  parser: {
    ...ucpathCheckJobRowSurface.parser,
    rules: [jobRowRule, transactionRule],
    unmatched: ucpathCheckTransactionSurface.parser.unmatched,
  },
  examples: [jobRowExample, transactionExample],
} satisfies InputRunSurface;
