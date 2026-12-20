import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { deriveIdempotencyKeyDigest } from "../../../../src/rules/write-safety/write-safety.js";
import { absentProbeEvidence, WRITE_FIXTURE_EID, WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { phasedWriteFixture } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";

const { cleanup, roundTrip, resolutionCommand } = createParkedWriteRoundTripTestWorld();
afterEach(cleanup);

it("rechecks a later phase under its original attempt without repeating the confirmed draft", async () => {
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
  const target = { runId, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation };
  assert.equal(kernel.execute(resolutionCommand("recheck-write", target, {})).state, "applied");
  assert.equal(kernel.execute(resolutionCommand("recheck-write", target, {})).state, "conflict");
  world.probeResults.push({ state: "present", proof: { transactionId: "T998877" } });
  const offset = world.events.length;
  await harness.resume();
  const resumed = database.authority.runs.get(runId);
  assert.ok(resumed?.lifecycle.state === "terminal" && resumed.lifecycle.outcome === "done", JSON.stringify(resumed?.lifecycle));
  assert.deepEqual(world.events.slice(offset).filter(event => /probe|commit-click|prepare|verify/u.test(event)), ["probe"]);
  const settled = database.authority.writeIntents.get(intent.writeIntentId);
  assert.ok(settled?.status === "committed" && settled.currentAttemptId === intent.currentAttemptId && settled.generation === intent.generation);
});
