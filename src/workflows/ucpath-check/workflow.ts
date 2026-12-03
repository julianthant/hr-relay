import { defineCanonicalInput } from "../../models/workflow/canonical-input.js";
import { UcpathCheckInput, UcpathCheckResult, ucpathCheckJobRowExample, ucpathCheckTransactionExample } from "../../models/workflows/ucpath-check/input.js";
import { defineWorkflowRole } from "../../workflow-kit/validation/module-role.js";
import { defineWorkflow } from "../../workflow-kit/workflow-definition.js";
import { requireFact } from "../../workflow-kit/workflow.js";
import { ucpathCheckInputRunSurface } from "./input-run.js";
import { ucpathCheckJobRow } from "./steps/job-row/step.js";
import { ucpathCheckTransaction } from "./steps/transaction/step.js";

export const ucpathCheckWorkflow = defineWorkflow({
  id: "ucpath-check",
  version: 2,
  code: "uc",
  label: "Check in UCPath",
  summary: "Reads current job status and termination date, or checks whether a specific transaction saved in UCPath.",
  icon: "Search",
  category: "search",
  requiredWorkbookFields: [],
  input: UcpathCheckInput,
  canonicalInput: defineCanonicalInput(UcpathCheckInput, UcpathCheckInput, [ucpathCheckJobRowExample, ucpathCheckTransactionExample]),
  inputSubject: "eid",
  surface: { shape: "single" },
  enqueue: "reject-active",
  actions: { enabled: ["cancel", "delete"] },
  role: defineWorkflowRole({ kind: "composition" }),
  scenarios: ["ucpath-check/job-row", "ucpath-check/transaction"],
  identity: { matchKey: input => input.checkKind === "transaction"
    ? `${input.checkKind}:${input.emplId}:${input.transactionNumber}`
    : `${input.checkKind}:${input.emplId}` },
  presentation: { title: ({ emplId }) => emplId },
  capabilities: { review: false, editData: false },
  details: [],
  verdicts: [],
  outcomeProjection: { fieldPath: "state", cases: [
    { value: "found", label: "Found", tone: "success" },
    { value: "not-found", label: "Person not found", tone: "neutral" },
    { value: "multiple-matches", label: "Multiple matches", tone: "warning" },
    { value: "saved", label: "Saved", tone: "success" },
    { value: "transaction-not-found", label: "Transaction not found", tone: "neutral" },
    { value: "withdrawn", label: "Withdrawn", tone: "neutral" },
    { value: "denied", label: "Denied", tone: "warning" },
  ] },
  surfaces: { inputRun: ucpathCheckInputRunSurface },
  steps(author) {
    const jobRow = ucpathCheckJobRow.build(author);
    const transaction = ucpathCheckTransaction.build(author);
    return {
      steps: [...jobRow.steps, ...transaction.steps],
      result: author.result(UcpathCheckResult, [jobRow.row, transaction.read], ({ input, outputs }) =>
        input.checkKind === "job-row"
          ? requireFact(outputs["job-row"], "job-row", "result")
          : requireFact(outputs["read-transaction"], "read-transaction", "result")),
    };
  },
});
