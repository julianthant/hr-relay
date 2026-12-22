import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { compensationWorkflow } from "./workflow.js";
import { compensationEligibilityDefinition } from "./steps/eligibility/step.js";
import { compensationWorkHistoryDefinition } from "./steps/work-history/step.js";
import { compensationTransactionDefinition } from "./steps/transaction/step.js";

export const registration = deepFreeze({ definition: compensationWorkflow, loadStore: async () => (await import("./task-registry.js")).compensationStore,
  proofs: [
    defineStepProof(compensationWorkflow, compensationEligibilityDefinition),
    defineStepProof(compensationWorkflow, compensationWorkHistoryDefinition),
    defineStepProof(compensationWorkflow, compensationTransactionDefinition),
  ] } as const);
