import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import type { FailureRecord } from "../../models/trust/failure.js";
import { ONBOARDING_I9_LOOKUP_EDGE_ID } from "../../models/workflows/i9-lookup/input.js";
import { OnboardingReadI9Lookup } from "../../models/workflows/onboarding/read-i9-lookup.js";
import { i9LookupWorkflow } from "../i9-lookup/workflow.js";
import { onboardingWorkflow } from "./workflow.js";
import { onboardingCrmDataDefinition } from "./steps/crm-data/step.js";
import { onboardingUcpathSearchDefinition } from "./steps/ucpath-search/step.js";
import { onboardingI9SearchDefinition } from "./steps/i9-search/step.js";
import { onboardingHireWritesDefinition } from "./steps/hire-review/step.js";
import { onboardingReferenceCheckDefinition } from "./steps/reference-check/step.js";

export const registration = deepFreeze({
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

const lookupStep = onboardingWorkflow.steps.find(([group]) => group.key === onboardingI9SearchDefinition.group.key);
const lookupTask = lookupStep?.[1].find(entry => entry.kind === "task" && entry.contracts[0]?.id === OnboardingReadI9Lookup.id);
const lookupDelegate = lookupTask?.references.find(entry =>
  entry.kind === "delegate" && "edgeId" in entry && entry.edgeId === ONBOARDING_I9_LOOKUP_EDGE_ID);
if (lookupTask === undefined || lookupDelegate === undefined) {
  throw new Error("Onboarding I-9 search is missing its declared lookup task or delegation");
}
const lookupNodeId = lookupTask.id;
const lookupDelegateNodeId = lookupDelegate.id;

export const onboardingI9LookupClassification = Object.freeze({
  matchesParentWorkflow: (workflow: FailureRecord["workflowId"]) => workflow === onboardingWorkflow.id,
  matchesFailure: ({ nodeId, code }: Pick<FailureRecord, "nodeId" | "code">) =>
    nodeId === lookupNodeId && code === OnboardingReadI9Lookup.errorCodes[0],
  matchesInvocation: ({ nodeId, edgeId }: Readonly<{ nodeId: string; edgeId: string }>) =>
    nodeId === lookupDelegateNodeId && edgeId === ONBOARDING_I9_LOOKUP_EDGE_ID,
  matchesChildWorkflow: (workflow: FailureRecord["workflowId"]) => workflow === i9LookupWorkflow.id,
});
