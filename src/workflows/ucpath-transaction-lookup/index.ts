import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { searchTransactionsStep } from "./steps/search/step.js";
import { ucpathTransactionLookupWorkflow } from "./workflow.js";

export const registration = deepFreeze({
  definition: ucpathTransactionLookupWorkflow,
  loadStore: async () => (await import("./task-registry.js")).ucpathTransactionLookupStore,
  proofs: [defineStepProof(ucpathTransactionLookupWorkflow, searchTransactionsStep)],
} as const);
