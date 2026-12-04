import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { WriteSafetyAuthorityError } from "../../../../src/rules/write-safety/write-safety.js";
import { absentProbeEvidence, WRITE_FIXTURE_NOW, writeFixtureQueuedRun } from "../../../support/fixtures/write-sequencer-fixtures.js";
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

test.todo("ordinary live-present preview applies the commit contract proof projection (#2072)");
