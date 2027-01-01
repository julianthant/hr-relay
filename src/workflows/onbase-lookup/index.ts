import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { onbaseLookupStep } from "./steps/lookup/step.js";
import { onbaseLookupWorkflow } from "./workflow.js";

export const registration = deepFreeze({
  definition: onbaseLookupWorkflow,
  loadStore: async () => (await import("./task-registry.js")).onbaseLookupStore,
  proofs: [defineStepProof(onbaseLookupWorkflow, onbaseLookupStep)],
} as const);
