import { z } from "zod";
import { ItemIdSchema, RunIdSchema, taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { childRunOutcomeSchema } from "../../workflow/graph.js";
import { I9SignerOutputSchema } from "../../systems/i9/read-section2-signer.js";
import type { FailureRecord } from "../../trust/failure.js";
import { I9_LOOKUP_WORKFLOW_ID, ONBOARDING_I9_LOOKUP_EDGE_ID, ONBOARDING_WORKFLOW_ID } from "../i9-lookup/input.js";
import { HireSubjectSchema } from "./match-hire-subject.js";

export const ONBOARDING_I9_LOOKUP_NODE_ID = "i9-lookup";
export const ONBOARDING_I9_LOOKUP_CHILD_NODE_ID = "i9-lookup-child";

export const OnboardingI9OutcomeSchema = childRunOutcomeSchema(I9SignerOutputSchema);
export const OnboardingI9NotRequiredSchema = z.strictObject({
  state: z.literal("not-required"), subjectState: z.enum(["existing-person", "review-required"]),
});
export const OnboardingI9LookupSchema = z.discriminatedUnion("state", [
  OnboardingI9NotRequiredSchema,
  z.strictObject({ state: z.literal("checked"), childRunId: RunIdSchema, result: I9SignerOutputSchema }),
]);

export const OnboardingReadI9Lookup = defineTaskContract({
  id: taskId("workflow:onboarding/read-i9-lookup"), title: "Retain delegated I-9 lookup", effect: "read",
  input: z.strictObject({ subject: HireSubjectSchema, expectedItemId: ItemIdSchema, outcomes: z.array(OnboardingI9OutcomeSchema) }),
  output: OnboardingI9LookupSchema, errorCodes: ["ONBOARDING_I9_LOOKUP_UNRESOLVED"],
  subject: { kind: "none", reason: "retains only the exact delegated child outcome or the explicit no-lookup branch" },
  freshness: { defaultMaxAgeMs: Infinity, defaultOverride: "forbidden" }, provenance: { default: "derived" }, scenarios: [],
  example: { state: "checked", childRunId: "aaaaaaaa-0001-4000-8000-000100000001", result: { i9Status: "not-found", signerName: "" } },
});

export const onboardingI9LookupClassification = Object.freeze({
  matchesParentWorkflow: (workflow: FailureRecord["workflowId"]) => workflow === ONBOARDING_WORKFLOW_ID,
  matchesFailure: ({ nodeId, code }: Pick<FailureRecord, "nodeId" | "code">) =>
    nodeId === ONBOARDING_I9_LOOKUP_NODE_ID && code === OnboardingReadI9Lookup.errorCodes[0],
  matchesInvocation: ({ nodeId, edgeId }: Readonly<{ nodeId: string; edgeId: string }>) =>
    nodeId === ONBOARDING_I9_LOOKUP_CHILD_NODE_ID && edgeId === ONBOARDING_I9_LOOKUP_EDGE_ID,
  matchesChildWorkflow: (workflow: FailureRecord["workflowId"]) => workflow === I9_LOOKUP_WORKFLOW_ID,
});
