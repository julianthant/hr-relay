import { emergencyContactPageLabel } from "../../models/dashboard/daily-records.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { onbaseImportPagesDefinition } from "./steps/members/step.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { onbaseImportWorkflow } from "./workflow.js";

export const registration = deepFreeze({
  developmentListing: "dashboard",
  definition: onbaseImportWorkflow,
  records: { members: [{ workflow: "onbase", edge: "approved-records" }], reviewRecords: { document: emergencyContactPageLabel } },
  loadStore: async () => (await import("./task-registry.js")).onbaseImportStore,
  proofs: [defineStepProof(onbaseImportWorkflow, onbaseImportPagesDefinition)],
} as const);

export { registration as onbase } from "../onbase/index.js";
