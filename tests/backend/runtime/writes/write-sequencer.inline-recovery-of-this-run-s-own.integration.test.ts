import { fenceWriteFixture } from "../../../support/helpers/write-fence-fixture.js";
import { createWriteSequencerTestWorld } from "../../../support/helpers/backend/write-sequencer-world.js";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { WriteParkedError } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import { absentProbeEvidence, WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";

const {harness, claimRunning, contextFor, intentByKey, attemptingIntentFixture, cleanup } = createWriteSequencerTestWorld();

afterEach(cleanup);

describe("inline recovery of this run's own attempting intent", () => {

  it("parks on an absent recovery probe — one observation is never retry authority", async () => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    assert.equal(
      fenceWriteFixture(h.database, attemptingIntentFixture(WRITE_FIXTURE_RUN_ID)).state,
      "fenced",
    );
    h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
    await assert.rejects(
      h.execute(contextFor(run, claim)),
      (error: unknown) => error instanceof WriteParkedError && error.parkCode === "unknown",
    );
    assert.deepEqual(h.world.events, ["probe"]);
    assert.equal(intentByKey(h.database)?.status, "parked");
    assert.equal(h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID)?.lifecycle.state, "parked-write");
  });
});


it("reads once after an interrupted attempt and settles the original receipt without another click", async () => {
  const h = await harness();
  const { run, claim } = claimRunning(h.database, h.clock);
  const original = attemptingIntentFixture(WRITE_FIXTURE_RUN_ID);
  assert.equal(fenceWriteFixture(h.database, original).state, "fenced");
  const proof = { transactionId: "T123456" };
  h.world.probeResults.push({ state: "present", proof });

  const outcome = await h.execute(contextFor(run, claim));
  assert.deepEqual(outcome, { disposition: "committed", proofSource: "recovery-probe", output: proof, proof });
  assert.deepEqual(h.world.events, ["probe"]);
  const intent = intentByKey(h.database);
  assert.ok(intent?.status === "committed");
  assert.equal(intent.currentAttemptId, original.attempt.writeAttemptId);
  assert.equal(intent.bindingProofDigest, original.attempt.bindingProofDigest);
  assert.deepEqual(intent.completionProof.value, proof);
  assert.equal(h.database.authority.writeAttempts.listByIntent(intent.writeIntentId).length, 1);
});

it("refuses a changed permanent key before reading or clicking when the original attempt is unresolved", async () => {
  const h = await harness();
  const { run, claim } = claimRunning(h.database, h.clock);
  const original = attemptingIntentFixture(WRITE_FIXTURE_RUN_ID);
  assert.equal(fenceWriteFixture(h.database, original).state, "fenced");
  const context = contextFor(run, claim);
  const before = intentByKey(h.database);
  await assert.rejects(h.execute({ ...context, scope: { ...context.scope, input: { eid: "10000002" } } }),
    /target changed after its original attempt/u);
  assert.deepEqual(h.world.events, []);
  assert.deepEqual(intentByKey(h.database), before);
});
