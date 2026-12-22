import { ReadRetentionRow } from "../../models/workflows/i9-check/read-retention-row.js";
import type { WorkflowRecordsDeclaration } from "../../workflow-kit/records-declaration.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { i9CheckPersonLookupDefinition } from "./steps/person-lookup/step.js";
import { i9CheckPersonMatchDefinition } from "./steps/person-match/step.js";
import { i9CheckRosterMatchDefinition } from "./steps/roster-match/step.js";
import { i9CheckReferenceCheckDefinition } from "./steps/reference-check/step.js";
import { i9CheckWorkflow } from "./workflow.js";

const records: WorkflowRecordsDeclaration = {
  subject: (run, result) => {
    const parsed = result === undefined ? undefined : ReadRetentionRow.output.safeParse(result.result.value);
    if (parsed?.success === false) return { unavailableReason: "older-evidence-format" };
    if (run.envelope.stepOmissions?.some(entry => entry.step === "person-match")) return { unavailableReason: "identity-not-verified" };
    const identity = parsed?.data.identity;
    return identity?.status === "found" ? { eid: identity.eid, name: identity.name } : {};
  },
};

export const registration = deepFreeze({
  records,
  definition: i9CheckWorkflow,
  loadStore: async () => (await import("./task-registry.js")).i9CheckStore,
  proofs: [
    defineStepProof(i9CheckWorkflow, i9CheckPersonMatchDefinition),
    defineStepProof(i9CheckWorkflow, i9CheckPersonLookupDefinition),
    defineStepProof(i9CheckWorkflow, i9CheckRosterMatchDefinition),
    defineStepProof(i9CheckWorkflow, i9CheckReferenceCheckDefinition),
  ],
} as const);
