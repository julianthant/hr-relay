import type { WorkflowRecordsDeclaration } from "../../workflow-kit/records-declaration.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { i9CheckStartDocumentsDefinition } from "./steps/documents/step.js";
import { i9CheckStartRosterReferenceDefinition } from "./steps/roster-reference/step.js";
import { i9CheckStartRetentionDefinition } from "./steps/retention/step.js";
import { i9CheckStartWorkflow } from "./workflow.js";

const records: WorkflowRecordsDeclaration = { members: [{ workflow: "i9-check", edge: "i9-people" }] };

export const registration = deepFreeze({
  records,
  definition: i9CheckStartWorkflow,
  loadStore: async () => (await import("./task-registry.js")).i9CheckStartStore,
  proofs: [defineStepProof(i9CheckStartWorkflow, i9CheckStartDocumentsDefinition),
    defineStepProof(i9CheckStartWorkflow, i9CheckStartRosterReferenceDefinition), defineStepProof(i9CheckStartWorkflow, i9CheckStartRetentionDefinition)],
} as const);

export { registration as i9Check } from "../i9-check/index.js";
