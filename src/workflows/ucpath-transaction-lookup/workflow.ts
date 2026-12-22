import { UcpathSearchTransactions, UcpathTransactionSearchInput } from "../../models/systems/ucpath/search-transactions.js";
import { defineCanonicalInput } from "../../models/workflow/canonical-input.js";
import {
  UcpathTransactionLookupInput,
  ucpathTransactionLookupExample, ucpathTransactionLookupSurface,
} from "../../models/workflows/ucpath-transaction-lookup/input.js";
import { defineWorkflowRole } from "../../workflow-kit/validation/module-role.js";
import { defineWorkflow } from "../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep, requireFact } from "../../workflow-kit/workflow.js";

const group = {
  ...defineWorkflowStep({ key: "search", label: "Search SS Smart HR" }),
  description: "Read the employee’s matching Smart HR transactions and report when the search cannot be completed.",
  system: "ucpath",
  operatorFields: [
    { label: "Search result", visibility: "logs", sources: [{ nodeId: "search-transactions", kind: "output", fieldPath: "state" }],
      display: { cases: [{ value: "matched", text: "Matches found" }, { value: "no-match", text: "No matches" }, { value: "unknown", text: "Unknown" }] } },
    ...([
      ["reason", "Unknown reason"], ["rows.transactionId", "Transaction number"],
      ["rows.approvalStatus", "Approval status"], ["rows.action", "Action"], ["rows.startDate", "Start date"], ["rows.submittedAt", "Requested"],
    ] as const).map(([fieldPath, label]) => ({
      label, visibility: "logs" as const, sources: [{ nodeId: "search-transactions", kind: "output" as const, fieldPath }],
    })),
  ],
} as const;

export const ucpathTransactionLookupWorkflow = defineWorkflow({
  id: "ucpath-transaction-lookup", version: 1, code: "utl",
  label: "Search Smart HR Transactions", icon: "Search", category: "search",
  summary: "Checks SS Smart HR transactions by employee, optionally matching an exact T-number, approval status, action, or start-date range.",
  requiredWorkbookFields: [],
  input: UcpathTransactionLookupInput,
  canonicalInput: defineCanonicalInput(UcpathTransactionLookupInput, UcpathTransactionSearchInput, [ucpathTransactionLookupExample]),
  inputSubject: "eid", surface: { shape: "single" }, enqueue: "reject-active",
  actions: { enabled: ["cancel", "delete"] },
  role: defineWorkflowRole({ kind: "standalone" }),
  surfaces: { inputRun: ucpathTransactionLookupSurface },
  identity: { matchKey: input => JSON.stringify(input) },
  presentation: { title: ({ emplId }: UcpathTransactionLookupInput) => emplId },
  capabilities: { review: false, editData: false },
  details: [],
  verdicts: [],
  outcomeProjection: { fieldPath: "state", cases: [
    { value: "matched", label: "Matches found", tone: "success" },
    { value: "no-match", label: "No matches", tone: "neutral" },
    { value: "unknown", label: "Unknown", tone: "warning" },
  ] },
  scenarios: UcpathSearchTransactions.scenarios,
  steps(author) {
    const read = author.task({
      id: "search-transactions", step: group, contract: UcpathSearchTransactions, replay: "always-rerun",
    }, [], ({ input }: { input: UcpathTransactionLookupInput }) => input);
    return {
      steps: [[group, [read]]],
      result: author.result(UcpathSearchTransactions.output, [read], ({ outputs }) =>
        requireFact(outputs["search-transactions"], "search-transactions", "result")),
    };
  },
});
