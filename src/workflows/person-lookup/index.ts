import { PersonLookupResultSchema } from "../../models/workflows/person-lookup/result.js";
import type { WorkflowRecordsDeclaration } from "../../workflow-kit/records-declaration.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { personLookupActiveStatusDefinition } from "./steps/active-status/step.js";
import { personLookupCrmDatesDefinition } from "./steps/crm-dates/step.js";
import { personLookupCrossVerifyDefinition } from "./steps/cross-verify/step.js";
import { personLookupReferenceCheckDefinition } from "./steps/reference-check/step.js";
import { personLookupSearchingDefinition } from "./steps/searching/step.js";
import { personLookupWorkflow } from "./workflow.js";

const records: WorkflowRecordsDeclaration = {
  lookupIdentityVerified: run => !run.envelope.stepOmissions?.some(entry => entry.step === "searching"),
  subject: (run, result) => {
    const parsed = result === undefined ? undefined : PersonLookupResultSchema.safeParse(result.result.value);
    if (parsed?.success === false) return { unavailableReason: "older-evidence-format" };
    if (run.envelope.stepOmissions?.some(entry => entry.step === "searching")) return { unavailableReason: "identity-not-verified" };
    const status = parsed?.data.activeStatus;
    return status?.ucpathSelection === "resolved" ? { eid: status.details.eid, name: status.details.name } : {};
  },
};

export const registration = deepFreeze({
  records,
  definition: personLookupWorkflow,
  queueCapabilities: { sessionItemScope: true, groupedBatchLayout: true, retryBatchMembers: true },
  loadStore: async () => (await import("./task-registry.js")).personLookupStore,
  proofs: [
    defineStepProof(personLookupWorkflow, personLookupSearchingDefinition),
    defineStepProof(personLookupWorkflow, personLookupCrossVerifyDefinition),
    defineStepProof(personLookupWorkflow, personLookupActiveStatusDefinition),
    defineStepProof(personLookupWorkflow, personLookupCrmDatesDefinition),
    defineStepProof(personLookupWorkflow, personLookupReferenceCheckDefinition),
  ],
} as const);
