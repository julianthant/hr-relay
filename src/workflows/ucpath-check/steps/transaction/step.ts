import { UcpathReadExactTransaction } from "../../../../models/systems/ucpath/read-exact-transaction.js";
import { defineCanonicalInput } from "../../../../models/workflow/canonical-input.js";
import {
  UcpathCheckInput, UcpathCheckResult, UcpathCheckTransactionInput, ucpathCheckTransactionExample, ucpathCheckTransactionSurface,
} from "../../../../models/workflows/ucpath-check/input.js";
import type { WorkflowAuthor, WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { defineStep, inheritStepProof } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep, requireFact } from "../../../../workflow-kit/workflow.js";

const group = {
  ...defineWorkflowStep({ key: "transaction", label: "Read transaction status" }),
  description: "Find the exact transaction for the employee in Smart HR and read its status and Requested date.",
  system: "ucpath",
  operatorFields: [
    {
      label: "Lookup result", visibility: "logs",
      sources: [{ nodeId: "read-transaction", kind: "output", fieldPath: "state" }],
      display: { cases: [
        { value: "saved", text: "Saved" },
        { value: "not-saved", text: "Not saved" },
        { value: "transaction-not-found", text: "Transaction not found" },
        { value: "withdrawn", text: "Withdrawn" },
        { value: "denied", text: "Denied" },
      ] },
    },
    { label: "Transaction status", visibility: "logs", sources: [{ nodeId: "read-transaction", kind: "output", fieldPath: "status" }] },
    { label: "Saved date (Requested)", visibility: "logs", sources: [{ nodeId: "read-transaction", kind: "output", fieldPath: "savedDate" }] },
  ],
  review: {
    pages: [{
      id: "smart-hr-transaction",
      title: "Smart HR Transactions",
      mode: "Read only",
      nodeIds: ["read-transaction"],
      lines: [
        { id: "find-employee", kind: "click", target: "Search", nodeIds: ["read-transaction"] },
        { id: "read-transaction", kind: "read", text: "Opens the matching transaction and reads its status and Requested date.", nodeIds: ["read-transaction"] },
      ],
      fields: [{
        id: "employee-id", label: "Employee ID", inputField: "emplId", example: ucpathCheckTransactionExample.emplId,
        source: { origin: "Run input", detail: "The employee ID supplied through the Assistant.", chain: [] },
      }, {
        id: "transaction-number", label: "Transaction number", inputField: "transactionNumber", example: ucpathCheckTransactionExample.transactionNumber,
        source: { origin: "Run input", detail: "The exact transaction number supplied through the Assistant.", chain: [] },
      }],
    }],
    branchLabels: [],
  },
} as const;

function build<Input extends typeof UcpathCheckInput | typeof UcpathCheckTransactionInput>(author: WorkflowAuthor<Input>) {
  const read = author.task({
    id: "read-transaction", step: group, contract: UcpathReadExactTransaction, replay: "always-rerun",
    when: { kind: "equals", of: { from: "input", path: "checkKind" }, value: "transaction" },
  }, [], ({ input }) => {
    const { emplId, transactionNumber } = UcpathCheckTransactionInput.parse(input);
    return { emplId, transactionNumber };
  });
  return { steps: [[group, [read]]] as const, read };
}

export const ucpathCheckTransaction = defineStep({
  group, build,
  proof: {
    id: "ucpath-check-transaction", order: 41,
    build: (parent: WorkflowDefinition<typeof UcpathCheckInput, typeof UcpathCheckResult>) => ({
      ...inheritStepProof(parent), code: "uct", label: group.label, summary: "Proves the exact read in Smart HR Transactions.",
      input: UcpathCheckTransactionInput,
      canonicalInput: defineCanonicalInput(UcpathCheckTransactionInput, UcpathCheckTransactionInput, [ucpathCheckTransactionExample]),
      surfaces: { inputRun: ucpathCheckTransactionSurface },
      scenarios: ["ucpath-check/transaction"] as const,
      steps(author: WorkflowAuthor<typeof UcpathCheckTransactionInput>) {
        const { steps, read } = build(author);
        return { steps, result: author.result(UcpathReadExactTransaction.output, [read], ({ outputs }) =>
          requireFact(outputs["read-transaction"], "read-transaction", "result")) };
      },
    }),
  },
});
