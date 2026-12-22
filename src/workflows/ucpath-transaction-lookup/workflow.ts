import { UcpathSearchTransactions, UcpathTransactionSearchInput } from "../../models/systems/ucpath/search-transactions.js";
import { defineCanonicalInput } from "../../models/workflow/canonical-input.js";
import {
  UcpathTransactionLookupInput,
  ucpathTransactionLookupExample, ucpathTransactionLookupReviewExample, ucpathTransactionLookupSurface,
} from "../../models/workflows/ucpath-transaction-lookup/input.js";
import { defineWorkflowRole } from "../../workflow-kit/validation/module-role.js";
import { defineWorkflow } from "../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep, requireFact } from "../../workflow-kit/workflow.js";

const reviewSource = { origin: "Run input", detail: "The value supplied when the run started.", chain: [] };

const group = {
  ...defineWorkflowStep({ key: "search", label: "Search SS Smart HR" }),
  description: "Read the employee’s matching Smart HR transactions and report when the search cannot be completed.",
  system: "ucpath",
  operatorFields: [
    { label: "Search result", visibility: "logs", sources: [{ nodeId: "search-transactions", kind: "output", fieldPath: "state" }],
      display: { cases: [
        { value: "matched", text: "Matches found" },
        { value: "no-match", text: "No transactions found" },
        { value: "filtered-no-match", text: "No matches for these filters" },
        { value: "unknown", text: "Unknown" },
      ] } },
    { label: "Unknown reason", visibility: "logs", sources: [{ nodeId: "search-transactions", kind: "output", fieldPath: "reason" }],
      display: { cases: [
        { value: "unreadable", text: "The Smart HR search could not be read" },
        { value: "search-cap", text: "The Smart HR search reached its row cap" },
        { value: "subject-mismatch", text: "The Smart HR rows belong to another employee" },
        { value: "invalid-start-date", text: "A start date needed by the date filter could not be read" },
        { value: "unsupported-status", text: "A transaction status is outside this search’s supported list" },
        { value: "action-label-unmatched", text: "No row carried that action label. Action labels can differ." },
      ] } },
    { label: "Check in UCPath", visibility: "logs", sources: [{ nodeId: "search-transactions", kind: "output", fieldPath: "checkInUcpath" }],
      display: { cases: [
        { value: true, text: "Use Check in UCPath to look up that one transaction." },
        { value: false, text: "This search does not name Check in UCPath" },
      ] } },
    ...([
      ["scannedRowCount", "Rows scanned"], ["appliedFilters", "Applied filters"],
      ["excludedByFilter.filter", "Excluded filter"], ["excludedByFilter.excludedCount", "Rows excluded by filter"],
      ["rows.transactionId", "Transaction number"],
      ["rows.approvalStatus", "Approval status"], ["rows.action", "Action"], ["rows.startDate", "Start date"], ["rows.submittedAt", "Requested"],
    ] as const).map(([fieldPath, label]) => ({
      label, visibility: "logs" as const, sources: [{ nodeId: "search-transactions", kind: "output" as const, fieldPath }],
    })),
  ],
  review: {
    pages: [{
      id: "smart-hr-search",
      title: "Smart HR Transactions",
      mode: "Read only",
      nodeIds: ["search-transactions"],
      lines: [
        { id: "find-employee", kind: "click", target: "Search", nodeIds: ["search-transactions"] },
        { id: "read-transactions", kind: "read", text: "Opens each listed transaction and reads its status, action, start date and Requested time.", nodeIds: ["search-transactions"] },
      ],
      fields: [{
        id: "employee-id", label: "Employee ID", inputField: "emplId", example: ucpathTransactionLookupReviewExample.emplId,
        source: reviewSource,
      }, {
        id: "transaction-number", label: "Transaction number", inputField: "transactionNumber",
        example: ucpathTransactionLookupReviewExample.transactionNumber, source: reviewSource,
      }, {
        id: "approval-status", label: "Approval status", inputField: "status",
        example: ucpathTransactionLookupReviewExample.status, source: reviewSource,
      }, {
        id: "action", label: "Action", inputField: "action", example: ucpathTransactionLookupReviewExample.action,
        source: reviewSource,
      }, {
        id: "from-date", label: "From", inputField: "from", example: ucpathTransactionLookupReviewExample.from,
        source: reviewSource,
      }, {
        id: "through-date", label: "Through", inputField: "through", example: ucpathTransactionLookupReviewExample.through,
        source: reviewSource,
      }],
    }],
    branchLabels: [],
  },
} as const;

function lookupMatchKey(input: UcpathTransactionLookupInput) {
  const filters = [
    input.transactionNumber,
    input.status === undefined ? undefined : `status ${input.status}`,
    input.action === undefined ? undefined : `action ${input.action}`,
    input.from === undefined ? undefined : `from ${input.from}`,
    input.through === undefined ? undefined : `through ${input.through}`,
  ].filter((part): part is string => part !== undefined);
  return filters.length === 0 ? input.emplId : `${input.emplId} · ${filters.join(" · ")}`;
}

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
