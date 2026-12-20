import { ReadWorkbookResult } from "../../../../models/processing/workbooks/read-result.js";
import { ProcessEidResultsInput } from "../../../../models/workflows/process-eid-results/input.js";
import { defineStep, inheritStepProof, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { requireFact } from "../../../../workflow-kit/workflow.js";
const group = { key: "publication", label: "Publish results workbook", description: "Publish this exact captured result table as a separate immutable local workbook.", operatorFields: [] };
function build(author: WorkflowAuthor<typeof ProcessEidResultsInput>) {
  const workbook = author.task({ id: "publish-results", step: group, contract: ReadWorkbookResult, replay: "checkpoint" }, [], ({ input }) => input);
  return { steps: [[group, [workbook]]] as const, result: author.result(ReadWorkbookResult.output, [workbook], ({ outputs }) => requireFact(outputs["publish-results"], "publish-results", "result")) };
}
export const processEidPublicationDefinition = defineStep({ group, build, proof: { id: "process-eid-publication", order: 45,
  build: (parent: WorkflowDefinition<typeof ProcessEidResultsInput>) => ({ ...inheritStepProof(parent), code: "pep", label: "Process EID publication", summary: group.description, steps: build }) } });
