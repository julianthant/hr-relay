import { ReadMatchOutcome } from "../../models/workflows/i9-check/read-match-outcome.js";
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
  subject: (run, result, checkpoint) => {
    const parsed = result === undefined ? undefined : ReadRetentionRow.output.safeParse(result.result.value);
    if (parsed?.success === false) return { unavailableReason: "older-evidence-format" };
    const identity = parsed?.data.identity;
    if (identity !== undefined && identity.status !== "found") return {};
    const omissions = run.envelope.stepOmissions;
    if (omissions?.some(entry => entry.step === "person-match" && entry.facts.status === "found")) {
      return { unavailableReason: "identity-not-verified" };
    }
    if (omissions?.some(entry => entry.step === "person-lookup")) {
      const match = checkpoint("match-outcome", ReadMatchOutcome.output);
      if (match.state === "older-format") return { unavailableReason: "older-evidence-format" };
      if (match.state !== "available" || match.value.identity.status !== "found") return { unavailableReason: "identity-not-verified" };
    }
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
