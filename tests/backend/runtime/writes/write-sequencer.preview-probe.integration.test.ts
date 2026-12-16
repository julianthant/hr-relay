import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, test } from "vitest";
import type { WriteSequencerContext } from "../../../../src/backend/runtime/execution/run-execution-write.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { repeatEvidenceDigest, repeatProofDigest } from "../../../../src/models/run/rerun.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { retainedRunProtectedBindings } from "../../../../src/models/write-safety/protected-input.js";
import { WriteSafetyAuthorityError } from "../../../../src/rules/write-safety/write-safety.js";
import {
  absentProbeEvidence, WRITE_FIXTURE_NODE_ID, WRITE_FIXTURE_NOW, WriteFixtureCommit, WriteFixtureProofSchema,
} from "../../../support/fixtures/write-sequencer-contracts.js";
import { writeFixtureQueuedRun } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { createWriteSequencerTestWorld } from "../../../support/helpers/backend/write-sequencer-world.js";

const { harness, claimRunning, contextFor, intentByKey, cleanup } = createWriteSequencerTestWorld();
afterEach(cleanup);

test("preview refuses absence evidence for another permanent key before staging", async () => {
  const h = await harness();
  const { run, claim } = claimRunning(h.database, h.clock, writeFixtureQueuedRun({ dryRun: true }));
  const absence = absentProbeEvidence(WRITE_FIXTURE_NOW);
  h.world.probeResults.push({
    ...absence,
    evidence: { ...absence.evidence, idempotencyKeyDigest: "0".repeat(64) },
  });

  await assert.rejects(h.executeDryRun(contextFor(run, claim, undefined, true)), (error: unknown) =>
    error instanceof WriteSafetyAuthorityError && error.authorityReason.code === "preview-probe-foreign-absence");
  assert.deepEqual(h.world.events, ["probe"]);
  assert.equal(intentByKey(h.database), undefined);
  assert.deepEqual(h.database.authority.writeIntents.countDryRunEvidenceByRun(run.envelope.runId), {
    writeIntents: 0, writeAttempts: 0, confirmedOperations: 0,
  });
});

const probed = { transactionId: "T654321" };
const projected = { transactionId: "T654321", documentNumber: "projected" };
const ProjectingCommit = { ...WriteFixtureCommit, writeSafety: { ...WriteFixtureCommit.writeSafety, completion: {
  ...WriteFixtureCommit.writeSafety.completion,
  proofFromPresentProbe: ({ proof }: { proof: typeof probed }) => ({ ...proof, documentNumber: "projected" }),
} } };

function projecting(context: WriteSequencerContext): WriteSequencerContext {
  return { ...context, node: { ...context.node, commit: { ...context.node.commit, uses: ProjectingCommit } } };
}

test("ordinary live-present preview applies the commit contract proof projection (#2072)", async () => {
  const h = await harness();
  const { run, claim } = claimRunning(h.database, h.clock, writeFixtureQueuedRun({ dryRun: true }));
  h.world.probeResults.push({ state: "present", proof: probed });

  const preview = await h.executeDryRun(projecting(contextFor(run, claim, undefined, true)));
  assert.deepEqual(preview.probe, {
    state: "present",
    proof: { schemaHash: deriveSchemaHash(WriteFixtureProofSchema, "output"), value: projected },
    output: { schemaHash: deriveSchemaHash(WriteFixtureProofSchema, "output"), value: projected },
  });
  assert.deepEqual(preview.outcome, { state: "already-present", proofSource: "live-probe" });
  assert.deepEqual(h.world.events, ["probe"]);
  assert.equal(intentByKey(h.database), undefined);
  assert.deepEqual(h.database.authority.writeIntents.countDryRunEvidenceByRun(run.envelope.runId), {
    writeIntents: 0, writeAttempts: 0, confirmedOperations: 0,
  });
});

test("real execution settles a live-present effect with the same projected proof as preview", async () => {
  const h = await harness();
  const { run, claim } = claimRunning(h.database, h.clock);
  h.world.probeResults.push({ state: "present", proof: probed });
  assert.deepEqual(await h.execute(projecting(contextFor(run, claim))),
    { disposition: "already-present", proofSource: "live-probe", output: projected, proof: projected });
  assert.deepEqual(h.world.events, ["probe"]);
});

test("source-bound live-present preview checks consent against the projected proof", async () => {
  const h = await harness();
  const original = claimRunning(h.database, h.clock);
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  h.world.commitOutput = probed;
  await h.execute(contextFor(original.run, original.claim));
  const baseline = intentByKey(h.database);
  assert.ok(baseline?.status === "committed");
  const current = h.database.authority.runs.get(original.run.envelope.runId);
  assert.ok(current);
  const source = h.database.authority.runs.transition({
    runId: current.envelope.runId, expectedVersion: current.version, claim: original.claim, now: WRITE_FIXTURE_NOW,
    lifecycle: { state: "terminal", outcome: "cancelled", endedAt: WRITE_FIXTURE_NOW },
  });
  assert.ok(source.state === "applied");

  const proof = { schemaHash: deriveSchemaHash(WriteFixtureProofSchema, "output"), value: projected };
  const warning = { nodeId: WRITE_FIXTURE_NODE_ID, taskId: baseline.taskId, system: baseline.system,
    businessKeyDigest: baseline.idempotencyKeyDigest, writeIntentId: baseline.writeIntentId };
  const queued = RunRecordSchema.parse(writeFixtureQueuedRun({ runId: randomUUID(), dryRun: true }));
  const bindings = retainedRunProtectedBindings(queued);
  const repeat = claimRunning(h.database, h.clock, { ...queued, envelope: { ...queued.envelope,
    attempt: 2, retryOf: current.envelope.runId, sourceBound: {
      source: { runId: current.envelope.runId, expectedVersion: source.run.version, intent: "rerun", selectedStepKeys: [WRITE_FIXTURE_NODE_ID] },
      warnings: [
        { ...warning, evidenceDigest: repeatEvidenceDigest(baseline, bindings) },
        { ...warning, evidenceDigest: repeatProofDigest(proof, bindings) },
      ],
      acknowledgment: "a".repeat(64), warningDigest: "a".repeat(64), confirmationCommandId: randomUUID(),
    } } });
  h.world.events.length = 0;
  h.world.probeResults.push({ state: "present", proof: probed });

  const preview = await h.executeDryRun(projecting(contextFor(repeat.run, repeat.claim, undefined, true)));
  assert.deepEqual(preview.probe, { state: "present", proof, output: proof });
  assert.equal(preview.outcome.state, "would-prepare");
  assert.ok(!h.world.events.some(event => event.startsWith("commit-click:")));
  assert.deepEqual(intentByKey(h.database), baseline);
});
