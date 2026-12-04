import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { ocrPageReadingDefinition } from "./steps/read-page/step.js";
import { ocrPageWorkflow } from "./workflow.js";

export const registration = deepFreeze({
  definition: ocrPageWorkflow,
  loadStore: async () => (await import("./task-registry.js")).ocrPageStore,
  proofs: [defineStepProof(ocrPageWorkflow, ocrPageReadingDefinition)],
} as const);
