import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineWorkflowStore } from "../../workflow-kit/task-registry.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { processEidResultsWorkflow } from "./workflow.js";
import { processEidPublicationDefinition } from "./steps/publication/step.js";
const store = defineWorkflowStore("process-eid-results", {});
export const registration = deepFreeze({ definition: processEidResultsWorkflow, loadStore: async () => store,
  proofs: [defineStepProof(processEidResultsWorkflow, processEidPublicationDefinition)] } as const);
