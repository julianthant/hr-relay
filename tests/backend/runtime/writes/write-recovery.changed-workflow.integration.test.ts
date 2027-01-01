import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import {
  writeFixtureDescriptorAtVersion2, writeFixtureDescriptorWithChangedInput, writeFixtureSaveDescriptor,
  writeFixtureSaveDescriptorAfterUnrelatedEdit,
} from "../../../support/fixtures/write-sequencer-descriptors.js";
import { parkedSection } from "../../../support/helpers/backend/parked-write-section.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";

const { cleanup, roundTrip, parkedIntent, resolutionCommand } = createParkedWriteRoundTripTestWorld();

afterEach(cleanup);

async function parkedBeforeUpdate(updated: Parameters<typeof roundTrip>[0]) {
  const harness = await roundTrip(updated);
  await harness.park();
  const { authority } = harness.database;
  const stored = () => ({ intent: parkedIntent(harness.database), run: authority.runs.get(WRITE_FIXTURE_RUN_ID) });
  const { intent, run } = stored();
  assert.ok(intent.status === "parked" && run?.lifecycle.state === "parked-write");
  const target = { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation };
  const saved = () => resolutionCommand("recheck-write", target, {});
  const checkAgain = () => {
    const command = saved();
    const { operatorConfirmedSaved: _saved, ...payload } = command.payload;
    return { ...command, payload };
  };
  const notSaved = () => resolutionCommand("resolve-write-absent", target, {});
  const markAsFailed = () => resolutionCommand("fail-read-back", target, {});
  return { harness, stored, commands: { saved, checkAgain, notSaved, markAsFailed } };
}

describe("answers to a save that waited while a Relay update changed its workflow", () => {
  it.each([
    { change: "a new workflow version", updated: writeFixtureDescriptorAtVersion2 },
    { change: "a removed saving step", updated: writeFixtureSaveDescriptorAfterUnrelatedEdit },
    { change: "a changed run input", updated: writeFixtureDescriptorWithChangedInput },
  ])("refuses the offered answers in plain words after $change and still ends the run", async ({ updated }) => {
    const { harness, stored, commands } = await parkedBeforeUpdate(updated);
    const offered = parkedSection(harness, updated).actions.map(action => action.key);
    for (const key of ["recheck-write", "confirm-write-saved", "resolve-write-absent", "fail-read-back"]) {
      assert.ok(offered.includes(key), key);
    }
    const before = stored();
    const events = [...harness.world.events];
    for (const answer of [commands.saved, commands.checkAgain, commands.notSaved]) {
      const result = harness.kernel.execute(answer());
      assert.ok(result.state === "rejected");
      assert.equal(result.code, "invalid-state");
      assert.match(result.message, /^This workflow changed in a Relay update after the save, so Relay cannot use this answer\. /u);
      assert.match(result.message, /The write remains parked\. Check .+, then choose Mark as failed\.$/u);
    }
    assert.deepEqual(stored(), before);
    assert.deepEqual(harness.world.events, events);
    assert.equal(harness.kernel.execute(commands.markAsFailed()).state, "applied");
  });

  it("keeps a missing saving step an error when the workflow contract did not change", async () => {
    const { harness, stored, commands } = await parkedBeforeUpdate(writeFixtureSaveDescriptor);
    const before = stored();
    assert.throws(() => harness.kernel.execute(commands.saved()), /transaction-node moved/u);
    assert.deepEqual(stored(), before);
  });
});
