import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { processEidWorkflow } from "./workflow.js";
import { processEidRosterDefinition } from "./steps/roster/step.js";
export const registration = deepFreeze({ definition: processEidWorkflow,
  loadStore: async () => (await import("./task-registry.js")).processEidStore,
  proofs: [defineStepProof(processEidWorkflow, processEidRosterDefinition)],
} as const);
export { registration as processEidRow } from "../process-eid-row/index.js";
export { registration as processEidResults } from "../process-eid-results/index.js";
