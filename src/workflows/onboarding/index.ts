import { HireWriteResultSchema } from "../../models/workflows/onboarding/result.js";
import type { WorkflowRecordsDeclaration } from "../../workflow-kit/records-declaration.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { onboardingWorkflow } from "./workflow.js";
import { onboardingCrmDataDefinition } from "./steps/crm-data/step.js";
import { onboardingUcpathSearchDefinition } from "./steps/ucpath-search/step.js";
import { onboardingI9SearchDefinition } from "./steps/i9-search/step.js";
import { onboardingHireWritesDefinition } from "./steps/hire-review/step.js";
import { onboardingReferenceCheckDefinition } from "./steps/reference-check/step.js";

const records: WorkflowRecordsDeclaration = {
  subject: (_run, result) => {
    if (result === undefined) return {};
    const parsed = HireWriteResultSchema.safeParse(result.result.value);
    if (!parsed.success) return { unavailableReason: "older-evidence-format" };
    const hireWrite = parsed.data.hireWrite;
    return hireWrite?.state === "verified" ? { eid: hireWrite.receipt.emplId, name: hireWrite.receipt.displayedName } : {};
  },
};

export const registration = deepFreeze({
  records,
  definition: onboardingWorkflow,
  loadStore: async () => (await import("./task-registry.js")).onboardingStore,
  proofs: [
    defineStepProof(onboardingWorkflow, onboardingCrmDataDefinition),
    defineStepProof(onboardingWorkflow, onboardingUcpathSearchDefinition),
    defineStepProof(onboardingWorkflow, onboardingI9SearchDefinition),
    defineStepProof(onboardingWorkflow, onboardingHireWritesDefinition),
    defineStepProof(onboardingWorkflow, onboardingReferenceCheckDefinition),
  ],
} as const);

export { registration as i9Lookup } from "../i9-lookup/index.js";
