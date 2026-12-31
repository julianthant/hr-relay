import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { buildGateParkSection } from "../../../../../src/backend/runs/queries/run-detail/gate-park.js";
import type { RunDetailQueryDeps } from "../../../../../src/backend/runs/queries/run-detail-types.js";
import { descriptorRuntimeNodes } from "../../../../../src/workflow-kit/workflow.js";
import { WriteIntentRecordSchema, deriveIdempotencyKeyDigest, deriveWriteBindingProofDigest } from "../../../../../src/rules/write-safety/write-safety.js";
import { FIXTURE_PARKED_WRITE_INTENT } from "../../../../support/fixtures/dashboard/run-detail/gates-park.js";
import { runRecordOf, uuidOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { ParkedWriteCheckResultSchema, ParkedWriteCheckTargetSchema } from "../../../../../src/rules/commands/commands.js";
import { deriveWriteAuthorityReason } from "../../../../../src/rules/write-safety/write-authority-reason.js";
import { UcpathReadTransactionFindings } from "../../../../../src/models/systems/ucpath/read-transaction-findings.js";
import { separationsDescriptor } from "../../../../support/helpers/registered-workflows.js";

const CONTRACT_KEYS: Readonly<Record<string, string>> = {
  "ucpath/create-termination": "ucpath:termination|10807012|2026-08-28",
  "ucpath/delete-pending-terminations": `ucpath:pending-terminations-clear:v2|10807012|${"a".repeat(64)}`,
  "kuali/save-separation-finalization": "kuali:3170001|finalization|T00012345",
};

it("serves typed-ID support from the exact runtime completion contract for each parked transaction", () => {
  const original = WriteIntentRecordSchema.parse(FIXTURE_PARKED_WRITE_INTENT);
  assert.ok(original.status === "parked");
  const nodes = descriptorRuntimeNodes(separationsDescriptor).filter(node => node.kind === "transaction");
  assert.ok(nodes.length >= 3);
  for (const node of nodes) {
    const run = runRecordOf({ seed: 1, workflow: "separations", descriptor: separationsDescriptor,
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
      canonical: { descriptors: { resolve: () => separationsDescriptor } },
    } as unknown as RunDetailQueryDeps;
    const response = buildGateParkSection(deps, run.envelope.runId, "parked-write");
    assert.ok(response.section === "parked-write");
    assert.equal(response.payload.acceptsTransactionId, node.commit.uses.id === "ucpath/create-termination", node.commit.uses.id);
    const mismatched = { ...deps, canonical: { ...deps.canonical!, descriptors: { resolve: () => undefined } } };
    const unavailable = buildGateParkSection(mismatched, run.envelope.runId, "parked-write");
    assert.ok(unavailable.section === "parked-write"); assert.equal(unavailable.payload.acceptsTransactionId, false);
  }
});

it("reads a parked write's prior check and document number only for a registered workflow", () => {
  const original = WriteIntentRecordSchema.parse(FIXTURE_PARKED_WRITE_INTENT);
  assert.ok(original.status === "parked");
  const taskId = "kuali/save-separation-finalization";
  const node = descriptorRuntimeNodes(separationsDescriptor).find(candidate => candidate.kind === "transaction" && candidate.commit.uses.id === taskId);
  assert.ok(node);
  const run = runRecordOf({ seed: 1, workflow: "separations", descriptor: separationsDescriptor,
    lifecycle: { state: "parked-write", writeIntentId: original.writeIntentId,
      intentGeneration: 1, parkedAt: original.updatedAt, code: "unknown", message: "Uncertain" } });
  const { runId, traceId } = run.envelope;
  const key = "kuali:3170001|finalization|T00012345";
  const bindingProof = { ...original.bindingProof, runId, attempt: 1, taskId, afterPrepareSpanPath: `${traceId}/${node.id}/prepare` };
  const intent = WriteIntentRecordSchema.parse({ ...original, runId, workflowId: "separations", itemId: run.envelope.itemId, taskId,
    system: "kuali", idempotencyKey: key, idempotencyKeyDigest: deriveIdempotencyKeyDigest("kuali", key),
    authorityReason: deriveWriteAuthorityReason("post-fence-commit-exception", "exception", "Uncertain"),
    bindingProof, bindingProofDigest: deriveWriteBindingProofDigest(bindingProof) });
  assert.ok(intent.status === "parked");
  const parked = { schemaVersion: 1, eventId: uuidOf(9801), workflow: "separations", scope: { kind: "run", runId },
    occurredAt: original.updatedAt, recordedAt: original.updatedAt, retentionDate: original.updatedAt.slice(0, 10), source: { kind: "native" },
    payload: { kind: "write-parked", workflow: "separations", runId, attempt: 1, traceId, nodeId: node.id, writeIntentId: intent.writeIntentId, generation: 1 },
    cursor: 7 };
  const scope = { installationId: uuidOf(9802), profileId: uuidOf(9803) };
  const target = ParkedWriteCheckTargetSchema.parse({ ...scope, workerId: "kuali-worker-1", lifetimeId: uuidOf(9804), expectedVersion: 1,
    runId, runVersion: run.version, workflowId: "separations", itemId: run.envelope.itemId, runAttempt: 1, traceId, nodeId: node.id,
    writeIntentId: intent.writeIntentId, intentVersion: intent.version, intentGeneration: intent.generation, writeAttemptId: intent.currentAttemptId,
    bindingProofDigest: intent.bindingProofDigest, occurrenceKeyDigest: intent.idempotencyKeyDigest });
  const result = ParkedWriteCheckResultSchema.parse({ commandId: uuidOf(9805), requestedBy: "local-operator", target, observedAt: original.updatedAt,
    held: true, provenance: "system-probe", state: "unknown", code: "PARKED_CHECK_UNKNOWN", probeTaskId: UcpathReadTransactionFindings.id,
    evidenceDigest: "0".repeat(64) });
  const audit = { request: { commandId: result.commandId, type: "check-parked-write", source: "run-detail", requestedBy: "local-operator", target },
    parkedWriteCheck: { result } };
  const parkedWriteChecks = vi.fn(() => [audit]);
  const depsFor = (descriptor: typeof separationsDescriptor | undefined) => ({
    runReader: { read: () => ({ state: "present", run }) }, authority: { getWriteIntent: () => intent },
    timeline: { withReadSnapshot: <T>(read: () => T) => read(), highWaterMark: () => 7, page: () => [parked] },
    descriptors: { resolve: () => undefined }, authorityIdentity: scope,
    canonical: { descriptors: { resolve: () => descriptor }, database: { authority: {
      commandAudits: { parkedWriteChecks }, writeIntents: { listUnresolved: () => [] },
      writeAttempts: { get: () => undefined }, workerSlots: { list: () => [] } } } },
  }) as unknown as RunDetailQueryDeps;

  const registered = buildGateParkSection(depsFor(separationsDescriptor), runId, "parked-write");
  assert.ok(registered.section === "parked-write");
  assert.equal(registered.payload.lastCheck?.commandId, result.commandId);
  assert.match(registered.payload.decision?.context ?? "", /3170001/u);

  parkedWriteChecks.mockClear();
  const retained = buildGateParkSection(depsFor(undefined), runId, "parked-write");
  assert.ok(retained.section === "parked-write");
  assert.equal(parkedWriteChecks.mock.calls.length, 0);
  assert.equal(retained.payload.lastCheck, undefined);
  assert.doesNotMatch(JSON.stringify(retained.payload), /3170001|T00012345/u);
});
