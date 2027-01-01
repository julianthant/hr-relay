import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { oathUploadWorkflow } from "./workflow.js";
import { inquiryDefinition } from "./steps/inquiry/step.js";

export const registration = deepFreeze({ definition: oathUploadWorkflow,
  loadStore: async () => (await import("./task-registry.js")).oathUploadStore,
  proofs: [defineStepProof(oathUploadWorkflow, inquiryDefinition)],
} as const);
