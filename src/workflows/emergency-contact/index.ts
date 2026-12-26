import type { WorkflowRecordsDeclaration } from "../../workflow-kit/records-declaration.js";
import { emergencyContactPageLabel } from "../../models/dashboard/daily-records.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { emergencyContactReadDocumentDefinition } from "./steps/read-document/step.js";
import { emergencyContactMembersDefinition } from "./steps/members/step.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { emergencyContactWorkflow } from "./workflow.js";

const records: WorkflowRecordsDeclaration = {
  members: [{ workflow: "emergency-contact-member", edge: "approved-records" }],
  reviewRecords: { document: emergencyContactPageLabel },
};

export const registration = deepFreeze({
  records,
  definition: emergencyContactWorkflow,
  loadStore: async () => (await import("./task-registry.js")).emergencyContactStore,
  proofs: [
    defineStepProof(emergencyContactWorkflow, emergencyContactReadDocumentDefinition),
    defineStepProof(emergencyContactWorkflow, emergencyContactMembersDefinition),
  ],
} as const);

export { registration as emergencyContactMember } from "../emergency-contact-member/index.js";
