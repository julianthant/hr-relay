import { ReadWorkbookResult } from "../../../../models/processing/workbooks/read-result.js";
import { ProcessEidResultsInput } from "../../../../models/workflows/process-eid-results/input.js";
import { defineStep, inheritStepProof, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { publishResults } from "../../tasks/publish-results.js";
import { requireFact } from "../../../../workflow-kit/workflow.js";
const group = { key: "publication", label: "Publish results workbook", description: "Publish this exact captured result table as a separate immutable local workbook.", operatorFields: [],
  review: { pages: [{ id: "results-workbook", title: "Results workbook", mode: "Read only", nodeIds: ["publish-results"],
    lines: [{ id: "publish-table", kind: "action", text: "Publish a new result workbook with the original source-row identities and lookup outcomes.", nodeIds: ["publish-results"] }],
    fields: [{ id: "workbook-name", label: "Workbook name", inputField: "name", example: "Process EID results",
      source: { origin: "Captured results", detail: "The separate output workbook name.", chain: [] } }],
  }], branchLabels: [] },
} as const;
function build(author: WorkflowAuthor<typeof ProcessEidResultsInput>) {
  const task = publishResults(group);
  const workbook = author.task(task.identity, [], task.bind);
  return { steps: [[group, [workbook]]] as const, result: author.result(ReadWorkbookResult.output, [workbook], ({ outputs }) => requireFact(outputs["publish-results"], "publish-results", "result")) };
}
export const processEidPublicationDefinition = defineStep({ group, build, proof: { id: "process-eid-publication", order: 55,
  build: (parent: WorkflowDefinition<typeof ProcessEidResultsInput>) => ({ ...inheritStepProof(parent), code: "pep", label: "Process EID publication", summary: group.description, steps: build }) } });
