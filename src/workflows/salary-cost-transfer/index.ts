import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { transferDefinition } from "./steps/transfer/step.js";
import { salaryCostTransferWorkflow } from "./workflow.js";

export const registration = deepFreeze({
  definition: salaryCostTransferWorkflow,
  loadStore: async () => (await import("./task-registry.js")).salaryCostTransferStore,
  proofs: [defineStepProof(salaryCostTransferWorkflow, transferDefinition)],
} as const);
