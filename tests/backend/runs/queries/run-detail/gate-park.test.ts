import assert from "node:assert/strict";
import { it } from "vitest";
import { buildGateParkSection } from "../../../../../src/backend/runs/queries/run-detail/gate-park.js";
import type { RunDetailQueryDeps } from "../../../../../src/backend/runs/queries/run-detail-types.js";
import { descriptorRuntimeNodes } from "../../../../../src/workflow-kit/workflow.js";
import { WriteIntentRecordSchema, deriveIdempotencyKeyDigest, deriveWriteBindingProofDigest } from "../../../../../src/rules/write-safety/write-safety.js";
import { FIXTURE_PARKED_WRITE_INTENT } from "../../../../support/fixtures/dashboard/run-detail/gates-park.js";
import { runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { onboardingModule, separationsDescriptor } from "../../../../support/helpers/registered-workflows.js";

const CONTRACT_KEYS: Readonly<Record<string, string>> = {
  "ucpath/create-termination": "ucpath:termination|10807012|2026-08-28",
  "ucpath/delete-pending-terminations": `ucpath:pending-terminations-clear:v2|10807012|${"a".repeat(64)}`,
  "kuali/save-separation-finalization": "kuali:3170001|finalization|T00012345",
  "ucpath/create-hire": "ucpath:hire|hire@example.test|2026-08-28|00000001",
  "i9/create-profile": "i9:profile|hire@example.test|fixture|hire|2000-01-01",
  "i9/create-remote-record": "i9:remote|fixture-profile|2026-08-28",
};

it("serves typed-ID support from the exact runtime completion contract for each parked transaction", () => {
  const original = WriteIntentRecordSchema.parse(FIXTURE_PARKED_WRITE_INTENT);
  assert.ok(original.status === "parked");
  const nodes = [separationsDescriptor, onboardingModule.descriptor].flatMap(descriptor =>
    descriptorRuntimeNodes(descriptor).filter(node => node.kind === "transaction").map(node => ({ descriptor, node })));
  assert.ok(nodes.length >= 3);
  for (const { descriptor, node } of nodes) {
    const run = runRecordOf({ seed: 1, workflow: descriptor.id, descriptor,
      lifecycle: { state: "parked-write", writeIntentId: original.writeIntentId,
        intentGeneration: 1, parkedAt: original.updatedAt, code: "unknown", message: "Uncertain" } });
    const taskId = node.commit.uses.id;
    const idempotencyKey = CONTRACT_KEYS[taskId];
    if (idempotencyKey === undefined) throw new Error(`no contract-valid key for ${taskId}`);
    const system = taskId.split("/")[0];
    const bindingProof = { ...original.bindingProof, runId: run.envelope.runId, attempt: run.envelope.attempt, taskId };
    const intent = WriteIntentRecordSchema.parse({ ...original, runId: run.envelope.runId,
      workflowId: run.envelope.workflow, itemId: run.envelope.itemId, taskId, system, idempotencyKey,
      idempotencyKeyDigest: deriveIdempotencyKeyDigest(system, idempotencyKey),
      bindingProof, bindingProofDigest: deriveWriteBindingProofDigest(bindingProof) });
    const deps = { runReader: { read: () => ({ state: "present", run }) }, authority: { getWriteIntent: () => intent },
      timeline: { withReadSnapshot: <T>(read: () => T) => read(), highWaterMark: () => 0, page: () => [] },
      descriptors: { resolve: () => undefined },
      canonical: { descriptors: { resolve: () => descriptor } },
    } as unknown as RunDetailQueryDeps;
    const response = buildGateParkSection(deps, run.envelope.runId, "parked-write");
    assert.ok(response.section === "parked-write");
    assert.equal(response.payload.acceptsTransactionId, node.commit.uses.id === "ucpath/create-termination", node.commit.uses.id);
    const restricted = taskId === "ucpath/create-hire" || taskId === "i9/create-profile";
    assert.equal(response.payload.actions.some(action => action.key === "resolve-write-absent"), !restricted, taskId);
    assert.ok(response.payload.decision);
    assert.equal(response.payload.decision.options.some(option => option.id === "not-saved"), !restricted, taskId);
    if (taskId === "ucpath/create-hire") {
      const saved = response.payload.actions.find(action => action.key === "recheck-write");
      assert.ok(saved?.kind === "command");
      assert.match(saved.detail ?? "", /run usually ends as failed before Relay checks UCPath, and the write stays parked\. A run that was recovered, or paused and resumed, can still complete the check\./u);
      assert.match(saved.confirm?.body ?? "", /run usually ends as failed before Relay checks UCPath, and the write stays parked\. A run that was recovered, or paused and resumed, can still complete the check\./u);
    }
    const mismatched = { ...deps, canonical: { ...deps.canonical!, descriptors: { resolve: () => undefined } } };
    const unavailable = buildGateParkSection(mismatched, run.envelope.runId, "parked-write");
    assert.ok(unavailable.section === "parked-write"); assert.equal(unavailable.payload.acceptsTransactionId, false);
  }
});
