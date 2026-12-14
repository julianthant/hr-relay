import type { WorkflowAuthor } from "../../../../workflow-kit/workflow-definition.js";
import { defineStep } from "../../../../workflow-kit/workflow-definition.js";
import type { SeparationsInput } from "../../workflow.js";
import { KUALI_EXTRACTION_DISPLAY } from "./kuali-extraction-display.js";
import {
  ACTION_NODE,
  actionNode,
  DOCUMENT_NODE,
  documentNode,
  KUALI_EXTRACTION_STEP,
  PLAN_NODE,
  planNode,
  TERMINATION_TYPE_NODE,
  terminationTypeNode,
} from "./kuali-extraction-nodes.js";
import { KUALI_EXTRACTION_OMISSION } from "./kuali-extraction-omission.js";
import { buildKualiReadProof } from "./kuali-extraction-proof.js";

export {
  ACTION_NODE,
  actionNode,
  DOCUMENT_NODE,
  documentNode,
  KUALI_EXTRACTION_STEP,
  PLAN_NODE,
  TERMINATION_TYPE_NODE,
  terminationTypeNode,
  KUALI_EXTRACTION_OMISSION,
};

type Author = WorkflowAuthor<typeof SeparationsInput>;

export function buildExtraction({ task, group }: Author) {
  const action = task(actionNode, [], ({ input }) => ({
    documentNumber: input.documentNumber,
  }));
  const document = task(documentNode, [action], ({ input, outputs }) => ({
    actionId: outputs[ACTION_NODE].actionId,
    documentNumber: input.documentNumber,
  }));
  const plan = task(planNode, [document], ({ input, outputs }) => ({
    documentNumber: input.documentNumber,
    employeeName: outputs[DOCUMENT_NODE].employee.name,
    lastDayWorked: outputs[DOCUMENT_NODE].separation.lastDayWorked,
    separationDate: outputs[DOCUMENT_NODE].separation.separationDate,
    observedAt: outputs[DOCUMENT_NODE].observedAt,
  }));
  const terminationType = task(
    terminationTypeNode,
    [document],
    ({ input, outputs }) => ({
      terminationType: outputs[DOCUMENT_NODE].separation.terminationType,
      observedOptions: outputs[DOCUMENT_NODE].options.terminationType,
      documentNumber: input.documentNumber,
    }),
  );
  return { action, document, plan, terminationType, steps: [[group(KUALI_EXTRACTION_STEP, { ...KUALI_EXTRACTION_DISPLAY, manual: KUALI_EXTRACTION_OMISSION }), [action, document, plan, terminationType]]] as const };
}

export const separationsKualiReadDefinition = defineStep({
  group: KUALI_EXTRACTION_STEP, build: buildExtraction,
  proof: { id: "separations-kuali-read", order: 1, build: buildKualiReadProof },
});
