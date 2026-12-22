import { UcpathSearchTransactions, UcpathTransactionSearchInput } from "../../models/systems/ucpath/search-transactions.js";
import { defineCanonicalInput } from "../../models/workflow/canonical-input.js";
import {
  UcpathTransactionLookupInput,
  ucpathTransactionLookupExample, ucpathTransactionLookupSurface,
} from "../../models/workflows/ucpath-transaction-lookup/input.js";
import { defineWorkflowRole } from "../../workflow-kit/validation/module-role.js";
import { defineWorkflow } from "../../workflow-kit/workflow-definition.js";
import { searchTransactionsStep } from "./steps/search/step.js";

function lookupMatchKey(input: UcpathTransactionLookupInput) {
  return [
    input.emplId,
    input.transactionNumber,
    input.status === undefined ? undefined : `status ${input.status}`,
    input.action === undefined ? undefined : `action ${input.action}`,
    input.from === undefined ? undefined : `from ${input.from}`,
    input.through === undefined ? undefined : `through ${input.through}`,
  ].filter(part => part !== undefined).join(" · ");
}

export const ucpathTransactionLookupWorkflow = defineWorkflow({
  id: "ucpath-transaction-lookup", version: 1, code: "ut",
  label: "Search Smart HR Transactions", icon: "Search", category: "search",
  summary: "Checks SS Smart HR transactions by employee, optionally matching an exact T-number, approval status, action, or start-date range.",
  requiredWorkbookFields: [],
  input: UcpathTransactionLookupInput,
  canonicalInput: defineCanonicalInput(UcpathTransactionLookupInput, UcpathTransactionSearchInput, [ucpathTransactionLookupExample]),
  inputSubject: "eid", surface: { shape: "single" }, enqueue: "reject-active",
  actions: { enabled: ["cancel", "delete"] },
  role: defineWorkflowRole({ kind: "composition" }),
  surfaces: { inputRun: ucpathTransactionLookupSurface },
  identity: { matchKey: lookupMatchKey },
  presentation: { title: ({ emplId }: UcpathTransactionLookupInput) => emplId },
  capabilities: { review: false, editData: false },
  details: [],
  verdicts: [],
  outcomeProjection: { fieldPath: "state", cases: [
    { value: "matched", label: "Matches found", tone: "success" },
    { value: "no-match", label: "No transactions found", tone: "neutral" },
    { value: "filtered-no-match", label: "No matches for these filters", tone: "neutral" },
    { value: "unknown", label: "Unknown", tone: "warning" },
  ] },
  scenarios: UcpathSearchTransactions.scenarios,
  steps: searchTransactionsStep.build,
});
