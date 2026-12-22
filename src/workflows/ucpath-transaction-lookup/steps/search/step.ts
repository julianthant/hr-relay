import { UcpathSearchTransactions } from "../../../../models/systems/ucpath/search-transactions.js";
import { UcpathTransactionLookupInput, ucpathTransactionLookupReviewExample } from "../../../../models/workflows/ucpath-transaction-lookup/input.js";
import { defineStep, inheritStepProof, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep, requireFact } from "../../../../workflow-kit/workflow.js";
import { searchTransactionsCall } from "../../tasks/search-transactions.js";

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

function build(author: WorkflowAuthor<typeof UcpathTransactionLookupInput>) {
  const call = searchTransactionsCall(group);
  const read = author.task(call.identity, [], call.bind);
  return {
    steps: [[group, [read]]] as const,
    result: author.result(UcpathSearchTransactions.output, [read], ({ outputs }) =>
      requireFact(outputs["search-transactions"], "search-transactions", "result")),
  };
}

export const searchTransactionsStep = defineStep({
  group, build,
  proof: {
    id: "ucpath-transaction-lookup-search", order: 43,
    build: (parent: WorkflowDefinition<typeof UcpathTransactionLookupInput, typeof UcpathSearchTransactions.output>) => ({
      ...inheritStepProof(parent), code: "us", label: group.label, summary: group.description, steps: build,
    }),
  },
});
