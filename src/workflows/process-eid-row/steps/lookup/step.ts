import { ReadTransactionEmployee } from "../../../../models/systems/ucpath/read-transaction-employee.js";
import { PERSON_LOOKUP_EXAMPLE_EID } from "../../../../models/workflows/person-lookup/input.js";
import { VerifyProcessEidRow } from "../../../../models/workflows/process-eid-row/verify-row.js";
import { MatchProcessEidEmployee } from "../../../../models/workflows/process-eid-row/match-employee.js";
import { ProcessEidRowInput, PROCESS_EID_ROW_EXAMPLE } from "../../../../models/workflows/process-eid-row/input.js";
import { defineStep, inheritStepProof, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { requireFact } from "../../../../workflow-kit/workflow.js";

const group = { key: "lookup", label: "Look up employee ID", system: "ucpath" as const,
  description: "Find the exact Smart HR transaction and compare its sole hire name against both roster spellings without changing UCPath or the roster.",
  operatorFields: [
    { label: "UCPath name", visibility: "logs" as const, sources: [{ nodeId: "lookup-transaction", kind: "output" as const, fieldPath: "ucpathName" }] },
    { label: "Name match", visibility: "logs" as const, sources: [{ nodeId: "match-employee", kind: "output" as const, fieldPath: "nameMatch" }] },
    { label: "Employee ID", visibility: "logs" as const, sources: [{ nodeId: "match-employee", kind: "output" as const, fieldPath: "emplId" }] },
  ],
  review: {
    pages: [{ id: "transaction-lookup", title: "Smart HR Transactions", mode: "Read only", nodeIds: ["verify-row", "lookup-transaction", "match-employee"],
      lines: [{ id: "verify-row", kind: "check", text: "Refuse a transaction shared by multiple captured rows before starting a lookup.", nodeIds: ["verify-row"] },
        { id: "exact-transaction", kind: "read", text: "Find the exact transaction and read its employee identity, status and effective date.", nodeIds: ["lookup-transaction"] },
        { id: "match-name", kind: "check", text: "Compare both available roster spellings and withhold an employee ID when neither matches.", nodeIds: ["match-employee"] }],
      fields: [{ id: "transaction-number", label: "Transaction number", inputField: "transactionNumber", example: PROCESS_EID_ROW_EXAMPLE.transactionNumber,
        source: { origin: "Captured roster", detail: "Transaction on the exact source row.", chain: [] } },
      { id: "lived-name", label: "Lived name", inputField: "livedName", example: PROCESS_EID_ROW_EXAMPLE.livedName,
        source: { origin: "Captured roster", detail: "Name retained from the selected worksheet.", chain: [] } },
      { id: "legal-name", label: "Legal name (when mapped)", inputField: "legalName", example: "Jordan Sampleworker",
        source: { origin: "Captured roster", detail: "Optional second spelling from the mapped full-name column.", chain: [] } },
      { id: "employee-id", label: "Employee ID", example: PERSON_LOOKUP_EXAMPLE_EID, taskFields: [{ nodeId: "match-employee", kind: "output", fieldPath: "emplId" }],
        source: { origin: "Smart HR transaction", detail: "Employee ID returned only after the roster name matches.", chain: [] } }],
    }], branchLabels: [],
  },
} as const;

function build(author: WorkflowAuthor<typeof ProcessEidRowInput>) {
  const row = author.task({ id: "verify-row", step: group, contract: VerifyProcessEidRow, replay: "checkpoint" }, [], ({ input }) => input);
  const lookup = author.task({ id: "lookup-transaction", step: group, contract: ReadTransactionEmployee, replay: "always-rerun" }, [row],
    ({ outputs }) => ({ transactionNumber: outputs["verify-row"].transactionNumber }));
  const result = author.task({ id: "match-employee", step: group, contract: MatchProcessEidEmployee, replay: "checkpoint" }, [row, lookup],
    ({ outputs }) => ({ row: outputs["verify-row"], lookup: outputs["lookup-transaction"] }));
  return { steps: [[group, [row, lookup, result]]] as const,
    result: author.result(MatchProcessEidEmployee.output, [result], ({ outputs }) => requireFact(outputs["match-employee"], "match-employee", "result")) };
}

export const processEidLookupDefinition = defineStep({ group, build,
  proof: { id: "process-eid-lookup", order: 54, build: (parent: WorkflowDefinition<typeof ProcessEidRowInput>) => ({
    ...inheritStepProof(parent), code: "pel", label: "Process EID lookup", summary: group.description, steps: build,
  }) },
});
