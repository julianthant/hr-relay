import { ReadTransactionEmployee } from "../../../../models/systems/ucpath/read-transaction-employee.js";
import { VerifyProcessEidRow } from "../../../../models/workflows/process-eid-row/verify-row.js";
import { MatchProcessEidEmployee } from "../../../../models/workflows/process-eid-row/match-employee.js";
import { ProcessEidRowInput } from "../../../../models/workflows/process-eid-row/input.js";
import { defineStep, inheritStepProof, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { requireFact } from "../../../../workflow-kit/workflow.js";

const group = { key: "lookup", label: "Look up employee ID", system: "ucpath" as const,
  description: "Find the exact Smart HR transaction and compare its sole hire name against both roster spellings without changing UCPath or the roster.",
  operatorFields: [
    { label: "UCPath name", visibility: "logs" as const, sources: [{ nodeId: "lookup-transaction", kind: "output" as const, fieldPath: "ucpathName" }] },
    { label: "Name match", visibility: "logs" as const, sources: [{ nodeId: "match-employee", kind: "output" as const, fieldPath: "nameMatch" }] },
    { label: "Employee ID", visibility: "logs" as const, sources: [{ nodeId: "match-employee", kind: "output" as const, fieldPath: "emplId" }] },
  ],
};

function build(author: WorkflowAuthor<typeof ProcessEidRowInput>) {
  const row = author.task({ id: "verify-row", step: group, contract: VerifyProcessEidRow, replay: "checkpoint" }, [], ({ input }) => input);
  const lookup = author.task({ id: "lookup-transaction", step: group, contract: ReadTransactionEmployee, replay: "always-rerun" }, [row], ({ outputs }) => ({ transactionNumber: outputs["verify-row"].transactionNumber }));
  const result = author.task({ id: "match-employee", step: group, contract: MatchProcessEidEmployee, replay: "checkpoint" }, [row, lookup], ({ outputs }) => ({ row: outputs["verify-row"], lookup: outputs["lookup-transaction"] }));
  return { steps: [[group, [row, lookup, result]]] as const,
    result: author.result(MatchProcessEidEmployee.output, [result], ({ outputs }) => requireFact(outputs["match-employee"], "match-employee", "result")) };
}

export const processEidLookupDefinition = defineStep({ group, build,
  proof: { id: "process-eid-lookup", order: 44, build: (parent: WorkflowDefinition<typeof ProcessEidRowInput>) => ({
    ...inheritStepProof(parent), code: "pel", label: "Process EID lookup", summary: group.description, steps: build,
  }) },
});
