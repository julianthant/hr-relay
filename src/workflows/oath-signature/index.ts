import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { oathSignatureWorkflow } from "./workflow.js";
import { crmWitnessDefinition } from "./steps/crm-witness/step.js";
import { employmentDefinition } from "./steps/employment/step.js";
import { signatureSaveDefinition } from "./steps/signature-save/step.js";

export const registration = deepFreeze({ definition: oathSignatureWorkflow,
  loadStore: async () => (await import("./task-registry.js")).oathSignatureStore,
  proofs: [defineStepProof(oathSignatureWorkflow, crmWitnessDefinition), defineStepProof(oathSignatureWorkflow, employmentDefinition),
    defineStepProof(oathSignatureWorkflow, signatureSaveDefinition)],
} as const);
