import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { electionDefinition } from "./steps/election/step.js";
import { payRuleUpdateDefinition } from "./steps/update/step.js";
import { kronosPayRuleWorkflow } from "./workflow.js";

export const registration = deepFreeze({
  definition: kronosPayRuleWorkflow,
  loadStore: async () => (await import("./task-registry.js")).kronosPayRuleStore,
  proofs: [defineStepProof(kronosPayRuleWorkflow, electionDefinition), defineStepProof(kronosPayRuleWorkflow, payRuleUpdateDefinition)],
} as const);
