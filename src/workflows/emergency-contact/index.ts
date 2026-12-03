import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { emergencyContactReadDocumentDefinition } from "./steps/read-document/step.js";
import { emergencyContactMembersDefinition } from "./steps/members/step.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { emergencyContactWorkflow } from "./workflow.js";
export const registration = deepFreeze({
  definition: emergencyContactWorkflow,
  loadStore: async () => (await import("./task-registry.js")).emergencyContactStore,
  proofs: [
    defineStepProof(emergencyContactWorkflow, emergencyContactReadDocumentDefinition),
    defineStepProof(emergencyContactWorkflow, emergencyContactMembersDefinition),
  ],
} as const);
