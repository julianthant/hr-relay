import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { deriveIdempotencyKeyDigest } from "../../../../src/rules/write-safety/write-safety.js";
import { absentProbeEvidence, WRITE_FIXTURE_EID, WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { phasedWriteFixture } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";

const { cleanup, roundTrip, resolutionCommand } = createParkedWriteRoundTripTestWorld();
afterEach(cleanup);

async function parkedPhase() {
  const { descriptor, commit } = phasedWriteFixture();
  const harness = await roundTrip(descriptor, undefined, descriptor, commit);
  const { database, world, kernel } = harness;
  const absent = absentProbeEvidence(WRITE_FIXTURE_NOW);
  world.probeResults.push(absent, { ...absent, evidence: { ...absent.evidence,
    idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", `${WRITE_FIXTURE_EID}|fixture-submit`) } });
  world.verifyResults.push({ state: "present", proof: world.commitOutput });
  world.afterCommitClickBeforeTaskSettlement = async () => {
    if (world.events.filter(event => event.startsWith("commit-click:")).length === 2) throw new Error("lost submission receipt");
  };
  harness.enqueue();
  await harness.resume();
  const runId = WRITE_FIXTURE_RUN_ID;
  const run = database.authority.runs.get(runId);
  assert.ok(run?.lifecycle.state === "parked-write", JSON.stringify([run?.lifecycle, world.events]));
  const intent = database.authority.writeIntents.get(run.lifecycle.writeIntentId);
  assert.ok(intent?.status === "parked" && intent.taskId === commit.id);
  return { harness, runId, run, intent, kernel, world, absent };
}

it.each(["present", "absent", "unknown"] as const)("rechecks a later phase after restart with %s evidence and no repeated draft", async verdict => {
  const { harness, runId, run, intent, kernel, world, absent } = await parkedPhase();
  const target = { runId, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation };
  assert.equal(kernel.execute(resolutionCommand("recheck-write", target, {})).state, "applied");
  assert.equal(kernel.execute(resolutionCommand("recheck-write", target, {})).state, "conflict");
  const restarted = harness.restart();
  world.probeResults.push(verdict === "present" ? { state: "present", proof: { transactionId: "T998877" } }
    : verdict === "absent" ? absent : { state: "unknown", reason: "offline", observedAt: WRITE_FIXTURE_NOW });
  const offset = world.events.length;
  await restarted.resume();
  const resumed = restarted.database.authority.runs.get(runId);
  const settled = restarted.database.authority.writeIntents.get(intent.writeIntentId);
  assert.deepEqual(world.events.slice(offset).filter(event => /probe|commit-click|prepare|verify/u.test(event)), ["probe"]);
  if (verdict !== "present") {
    assert.ok(resumed?.lifecycle.state === "parked-write" && settled?.status === "parked" && settled.recheck === undefined);
    assert.equal(settled.currentAttemptId, intent.currentAttemptId);
    assert.equal(settled.generation, intent.generation);
    return;
  }
  assert.ok(resumed?.lifecycle.state === "terminal" && resumed.lifecycle.outcome === "done", JSON.stringify(resumed?.lifecycle));
  assert.ok(settled?.status === "committed" && settled.currentAttemptId === intent.currentAttemptId && settled.generation === intent.generation);
});
