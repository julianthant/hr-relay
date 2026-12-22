import { deepFreeze } from "../../rules/validation/immutability.js";
import { ucpathTransactionLookupWorkflow } from "./workflow.js";

export const registration = deepFreeze({
  definition: ucpathTransactionLookupWorkflow,
  loadStore: async () => (await import("./task-registry.js")).ucpathTransactionLookupStore,
  proofs: [],
} as const);
