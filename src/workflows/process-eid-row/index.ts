import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { processEidRowWorkflow } from "./workflow.js";
import { processEidLookupDefinition } from "./steps/lookup/step.js";
export const registration = deepFreeze({ definition: processEidRowWorkflow,
  loadStore: async () => (await import("./task-registry.js")).processEidRowStore,
  proofs: [defineStepProof(processEidRowWorkflow, processEidLookupDefinition)],
} as const);
