import assert from "node:assert/strict";
import { it } from "vitest";
import { replayPresentation, RunReplayResultError } from "../../../../src/backend/runs/projections/run-state-presentation.js";
import { timelineCheckpointReference, TimelineEventRecordSchema } from "../../../../src/models/events/timeline.js";
import { RunCheckpointRecordSchema } from "../../../../src/models/workflow/checkpoint.js";
import { RunResultRecordSchema, deriveRunResultDigest, deriveTerminalDependencyDigest, deriveCheckpointOutputDigest, deriveCheckpointProvenanceDigest } from "../../../../src/models/run/result.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import { runRecordOf, uuidOf, instantOffsetOf } from "../../../support/helpers/backend/dashboard-run-seeds.js";
import { HASH_A, HASH_B } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { authorityIntegrityError } from "../../../../src/backend/storage/sqlite/authority-errors.js";

const at = instantOffsetOf(0, 1000);
const run = runRecordOf({ seed: 1, attempt: 2, lifecycle: { state: "terminal", outcome: "done", endedAt: at } });
const { envelope } = run;
const checkpoint = RunCheckpointRecordSchema.parse({ workflowId: envelope.workflow, itemId: envelope.itemId, nodeId: "read", attempt: 1,
  claimGeneration: 2, runId: uuidOf(2), output: { schemaHash: HASH_B, value: {} }, descriptorVersion: envelope.descriptorVersion,
  contractFingerprint: envelope.contractFingerprint, implFingerprint: HASH_A, provenance: [], writtenAt: at });
const eventId = lifecycleCommandId("timeline-checkpoint-replayed", { runId: envelope.runId, nodeId: checkpoint.nodeId, claimGeneration: run.claimGeneration });
const event = TimelineEventRecordSchema.parse({ schemaVersion: 1, cursor: 1, eventId, workflow: envelope.workflow,
  scope: { kind: "run", runId: envelope.runId }, occurredAt: at, recordedAt: at, retentionDate: at.slice(0, 10), source: { kind: "native" },
  payload: { kind: "checkpoint-replayed", runId: envelope.runId, workflow: envelope.workflow, attempt: envelope.attempt,
    claimGeneration: run.claimGeneration, checkpoint: timelineCheckpointReference(checkpoint) } });

it("requires a retained authenticated replay for the displayed run, even with an available checkpoint", () => {
  const checkpoints = () => [checkpoint];
  assert.equal(replayPresentation(run, {}, checkpoints)("read"), undefined);
  assert.deepEqual(replayPresentation(run, { readReplayEvent: () => event }, checkpoints)("read"), { attempt: 1, claimGeneration: 2 });
  assert.equal(replayPresentation(run, { readReplayEvent: () => ({ ...event, eventId: uuidOf(3) }) }, checkpoints)("read"), undefined);
  assert.equal(replayPresentation(run, { readReplayEvent: () => event }, () => [])("read"), undefined);
  const laterClaim = runRecordOf({ seed: 1, attempt: 2, claimGeneration: run.claimGeneration + 1,
    lifecycle: { state: "terminal", outcome: "done", endedAt: at } });
  assert.equal(replayPresentation(laterClaim, { readReplayEvent: () => event }, checkpoints)("read"), undefined);
  const changed = RunCheckpointRecordSchema.parse({ ...checkpoint, output: { schemaHash: HASH_B, value: { changed: true } } });
  assert.equal(replayPresentation(run, { readReplayEvent: () => event }, () => [changed])("read"), undefined);
});

it("credits a retained dependency only for its exact completed run", () => {
  const dependencies = [{ state: "resolved", nodeId: checkpoint.nodeId,
    checkpoint: { runId: checkpoint.runId, workflowId: checkpoint.workflowId, itemId: checkpoint.itemId, attempt: checkpoint.attempt, claimGeneration: checkpoint.claimGeneration },
    descriptorVersion: checkpoint.descriptorVersion, contractFingerprint: checkpoint.contractFingerprint, implFingerprint: checkpoint.implFingerprint,
    outputSchemaHash: checkpoint.output.schemaHash,
    outputDigest: deriveCheckpointOutputDigest(checkpoint.output),
    provenanceDigest: deriveCheckpointProvenanceDigest(checkpoint.provenance),
  }] as const;
  const result = { schemaHash: HASH_B, value: {} };
  const record = RunResultRecordSchema.parse({ runId: envelope.runId, workflowId: envelope.workflow, attempt: envelope.attempt,
    descriptorVersion: envelope.descriptorVersion, contractFingerprint: envelope.contractFingerprint, configFingerprint: envelope.configFingerprint,
    configSnapshotId: envelope.configSnapshotId, resultSchemaHash: result.schemaHash, result, resultDigest: deriveRunResultDigest(result),
    dependencies, dependencyDigest: deriveTerminalDependencyDigest(dependencies), createdAt: at });
  const completed = RunRecordSchema.parse({ ...run, completion: { ...run.completion, resultDigest: record.resultDigest } });
  assert.equal(replayPresentation(completed, { readRunResult: () => undefined }, () => [])("read"), undefined);
  assert.deepEqual(replayPresentation(completed, { readRunResult: () => record }, () => [])("read"), { attempt: 1, claimGeneration: 2 });
  assert.throws(() => replayPresentation(run, { readRunResult: () => record }, () => [])("read"), /run-replay-result-identity-mismatch/u);
  assert.throws(() => replayPresentation(completed, { readRunResult: () => ({ ...record, runId: checkpoint.runId }) }, () => [])("read"), /run-replay-result-identity-mismatch/u);
  const corrupt = authorityIntegrityError("terminal-result-completion-mismatch");
  assert.throws(() => replayPresentation(completed, { readRunResult: () => { throw corrupt; } }, () => [])("read"), /run-replay-result-invalid/u);
  const unread = { ...record, extra: true };
  assert.throws(() => RunResultRecordSchema.parse(unread));
  assert.deepEqual(replayPresentation(completed, { readRunResult: () => unread }, () => [])("read"), { attempt: 1, claimGeneration: 2 });
});

it("does not read checkpoints until a replay event authenticates", () => {
  let reads = 0;
  const checkpoints = () => {
    reads++;
    return [checkpoint];
  };
  const missing = replayPresentation(run, { readReplayEvent: () => undefined }, checkpoints);
  assert.equal(missing("read"), undefined);
  assert.equal(missing("other"), undefined);
  assert.equal(reads, 0);
  const replay = replayPresentation(run, { readReplayEvent: () => event }, checkpoints);
  assert.deepEqual(replay("read"), { attempt: 1, claimGeneration: 2 });
  assert.deepEqual(replay("read"), { attempt: 1, claimGeneration: 2 });
  assert.equal(reads, 1);
});

it("contains invalid replay checkpoints and propagates other read failures", () => {
  const source = { readReplayEvent: () => event };
  const corrupt = authorityIntegrityError("run_checkpoints-row-id-mismatch");
  const unavailable = new Error("checkpoint read unavailable");
  const invalid = replayPresentation(run, source, () => { throw corrupt; });
  assert.throws(() => invalid("read"), error => error instanceof RunReplayResultError && error.cause === corrupt);
  const failed = replayPresentation(run, source, () => { throw unavailable; });
  assert.throws(() => failed("read"), error => error === unavailable);
});
