import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { onbaseSourcePageDefinition } from "./steps/source-page/step.js";
import { onbaseImportDocumentDefinition } from "./steps/import-document/step.js";
import { onbaseWorkflow } from "./workflow.js";

export const registration = deepFreeze({
  definition: onbaseWorkflow,
  loadStore: async () => (await import("./task-registry.js")).onbaseWorkflowStore,
  proofs: [defineStepProof(onbaseWorkflow, onbaseSourcePageDefinition), defineStepProof(onbaseWorkflow, onbaseImportDocumentDefinition)],
} as const);
