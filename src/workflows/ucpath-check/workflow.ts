import { defineCanonicalInput } from "../../models/workflow/canonical-input.js";
import {
  UcpathCheckInput, UcpathCheckResult, ucpathCheckEmergencyContactsExample, ucpathCheckInputRunSurface,
  ucpathCheckJobRowExample, ucpathCheckTransactionExample,
} from "../../models/workflows/ucpath-check/input.js";
import { defineWorkflowRole } from "../../workflow-kit/validation/module-role.js";
import { defineWorkflow } from "../../workflow-kit/workflow-definition.js";
import { requireFact } from "../../workflow-kit/workflow.js";
import { ucpathCheckEmergencyContacts } from "./steps/emergency-contacts/step.js";
import { ucpathCheckJobRow } from "./steps/job-row/step.js";
import { ucpathCheckTransaction } from "./steps/transaction/step.js";

export const ucpathCheckWorkflow = defineWorkflow({
  id: "ucpath-check",
  version: 3,
  code: "uc",
  label: "Check in UCPath",
  summary: "Reads an employee's job status and termination date, a transaction's status and saved date, or emergency contacts on file in UCPath.",
  icon: "Search",
  category: "search",
  requiredWorkbookFields: [],
  input: UcpathCheckInput,
  canonicalInput: defineCanonicalInput(UcpathCheckInput, UcpathCheckInput, [
    ucpathCheckJobRowExample, ucpathCheckTransactionExample, ucpathCheckEmergencyContactsExample,
  ]),
  inputSubject: "eid",
  surface: { shape: "single" },
  enqueue: "reject-active",
  actions: { enabled: ["cancel", "delete"] },
  role: defineWorkflowRole({ kind: "composition" }),
  scenarios: ["ucpath-check/job-row", "ucpath-check/transaction", "ucpath-check/emergency-contacts"],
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
    { value: "not-saved", label: "Not saved", tone: "warning" },
    { value: "transaction-not-found", label: "Transaction not found", tone: "neutral" },
    { value: "withdrawn", label: "Withdrawn", tone: "neutral" },
    { value: "denied", label: "Denied", tone: "warning" },
    { value: "contacts-on-file", label: "Contacts on file", tone: "success" },
    { value: "no-contacts", label: "No contacts on file", tone: "neutral" },
  ] },
  surfaces: { inputRun: ucpathCheckInputRunSurface },
  steps(author) {
    const jobRow = ucpathCheckJobRow.build(author);
    const transaction = ucpathCheckTransaction.build(author);
    const contacts = ucpathCheckEmergencyContacts.build(author);
    return {
      steps: [...jobRow.steps, ...transaction.steps, ...contacts.steps],
      result: author.result(UcpathCheckResult, [jobRow.row, transaction.read, contacts.search, contacts.read], ({ input, outputs }) => {
        switch (input.checkKind) {
          case "job-row": return requireFact(outputs["job-row"], "job-row", "result");
          case "transaction": return requireFact(outputs["read-transaction"], "read-transaction", "result");
          case "emergency-contacts": return contacts.result(input.emplId, outputs);
        }
      }),
    };
  },
});
