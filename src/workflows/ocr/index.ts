import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { ocrSourcePagesDefinition } from "./steps/source-pages/step.js";
import { ocrWorkflow } from "./workflow.js";

export const registration = deepFreeze({
  definition: ocrWorkflow,
  loadStore: async () => (await import("./task-registry.js")).ocrWorkflowStore,
  proofs: [defineStepProof(ocrWorkflow, ocrSourcePagesDefinition)],
} as const);

export { registration as ocrPage } from "../ocr-page/index.js";
