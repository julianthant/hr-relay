import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { onbaseImportPagesDefinition } from "./steps/members/step.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { onbaseImportWorkflow } from "./workflow.js";

export const registration = deepFreeze({
  definition: onbaseImportWorkflow,
  loadStore: async () => (await import("./task-registry.js")).onbaseImportStore,
  proofs: [defineStepProof(onbaseImportWorkflow, onbaseImportPagesDefinition)],
} as const);
