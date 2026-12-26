import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { standaloneOcrReadDocument } from "./steps/read-document/step.js";
import { standaloneOcrWorkflow } from "./workflow.js";

export const registration = deepFreeze({
  queueCapabilities: { standaloneReadingRecovery: true },
  definition: standaloneOcrWorkflow,
  loadStore: async () => (await import("./task-registry.js")).standaloneOcrStore,
  proofs: [defineStepProof(standaloneOcrWorkflow, standaloneOcrReadDocument)],
} as const);
