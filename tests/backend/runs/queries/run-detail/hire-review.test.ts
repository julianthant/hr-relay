import assert from "node:assert/strict";
import { it } from "vitest";
import { resolveHireAnswer } from "../../../../../src/backend/runs/queries/run-detail/hire-review.js";
import type { RunDetailQueryDeps } from "../../../../../src/backend/runs/queries/run-detail-types.js";
import { SearchPersonMatchOutputSchema } from "../../../../../src/models/systems/ucpath/search-person-match.js";
import { deriveSchemaHash } from "../../../../../src/models/validation/schema-bound-value.js";
import { HirePlanSchema, OnboardingReadHirePlan } from "../../../../../src/models/workflows/onboarding/read-hire-plan.js";
import { OnboardingReadOtherHires } from "../../../../../src/models/workflows/onboarding/read-other-hires.js";
import type { RunRecord } from "../../../../../src/models/run/record.js";
import { GateArmAnswerRequestSchema } from "../../../../../src/rules/commands/commands.js";
import { runRecordOf, uuidOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { onboardingModule } from "../../../../support/helpers/registered-workflows.js";

const { descriptor } = onboardingModule;
const parkedAt = "2026-11-24T20:00:00.000Z";
const original = runRecordOf({ seed: 1, workflow: descriptor.id, descriptor, claimGeneration: 1, version: 3,
  lifecycle: { state: "parked-gate", gateId: "hire-review", resumeAt: "hire-review", parkedAt } });
const run: RunRecord = { ...original, input: { ...original.input, parsed: { ...original.input.parsed, value: { mode: "new-hire" } } } };
const transaction = { transactionId: "T009000001", approvalStatus: "Pending", effectiveDate: "10/02/2026", positionNumber: "87654321" };

function answerWith(transactions: readonly (typeof transaction)[]) {
  const stored = {
    "ucpath-source": [SearchPersonMatchOutputSchema, { hits: [], confirmed: [], dropped: [] }],
    "hire-plan": [HirePlanSchema, OnboardingReadHirePlan.example],
    "other-hires": [OnboardingReadOtherHires.output, { review: "needed", transactions }],
  } as const;
  const { runId, workflow, itemId, attempt, descriptorVersion, contractFingerprint } = run.envelope;
  const latest = (_workflow: string, _itemId: string, nodeId: keyof typeof stored) => {
    const [schema, value] = stored[nodeId];
    return { runId, workflowId: workflow, itemId, nodeId, attempt, descriptorVersion, contractFingerprint,
      output: { schemaHash: deriveSchemaHash(schema, "output"), value: schema.parse(value) } };
  };
  const deps = { runReader: { read: () => ({ state: "present", run }) },
    canonical: { database: { authority: { runCheckpoints: { latest } } } } } as unknown as RunDetailQueryDeps;
  const answer = resolveHireAnswer(deps, GateArmAnswerRequestSchema.parse({ commandId: uuidOf(70), requestedAt: parkedAt, requestedBy: "local-operator",
    source: "dashboard", family: "gate", type: "answer-gate-arm", target: { runId, gateId: "hire-review", expectedVersion: 3 },
    payload: { arm: "new-hire" } }), undefined);
  assert.ok(answer.state === "accepted" && answer.request.family === "gate" && answer.request.type === "resolve-gate", JSON.stringify(answer));
  return answer.request.payload.result.value;
}

it("stores the transaction IDs that the hire review showed", () => {
  assert.deepEqual(answerWith([transaction]), { decision: "new-hire", ruledOut: [], transactionIds: [transaction.transactionId] });
});

it("stores no transaction IDs when the review showed none", () => {
  assert.deepEqual(answerWith([]), { decision: "new-hire", ruledOut: [] });
});
