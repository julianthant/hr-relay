import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { WORKFLOW_RECORDS } from "../../../../src/backend/app/registries/workflow-descriptors.js";
import { createDailyRecordsReader } from "../../../../src/backend/runs/queries/daily-records.js";
import { DailyRecordsWireSchema } from "../../../../src/models/dashboard/daily-records.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { answerCancelledAbsent, cancelParkedSave, settleCancelledAbsent } from "../../../support/helpers/backend/cancelled-save-harness.js";
import { WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { receiptWriteDescriptor as writeFixtureDescriptor, receiptWriteRun as writeFixtureQueuedRun } from "../../../support/fixtures/cancelled-save.js";

const workersWorld = createParkedWriteRoundTripTestWorld(writeFixtureQueuedRun);
const roundTrip = () => workersWorld.roundTrip(writeFixtureDescriptor, undefined, writeFixtureDescriptor);
afterEach(workersWorld.cleanup);
type Harness = Awaited<ReturnType<typeof workersWorld.roundTrip>>;

function recordsOutcome(h: Harness, runId: string) {
  const reader = createDailyRecordsReader({
    database: h.database, records: WORKFLOW_RECORDS, sourceIdentity: "synthetic-profile", clock: h.clock,
    personKey: "f".repeat(64), labels: {},
  });
  const page = DailyRecordsWireSchema.parse(reader.read({ month: "2026-08", from: "2026-08-03", to: "2026-08-03" }));
  const rows = page.rows.filter(row => row.runId === runId);
  assert.equal(rows.length > 0, true);
  return rows.map(row => row.outcome);
}

function assertUnknownSave(h: Harness, runId: string) {
  const outcomes = recordsOutcome(h, runId);
  assert.equal(outcomes.includes("unknown"), true);
  assert.equal(outcomes.includes("cancelled"), false);
}

it("returns unknown in Records for a cancelled run until its unresolved save is answered", async () => {
  const h = await roundTrip();
  await h.park();
  assertUnknownSave(h, WRITE_FIXTURE_RUN_ID);
  const run = cancelParkedSave(h, WRITE_FIXTURE_RUN_ID);
  assertUnknownSave(h, WRITE_FIXTURE_RUN_ID);
  answerCancelledAbsent(h, run, workersWorld.resolutionCommand);
  assertUnknownSave(h, WRITE_FIXTURE_RUN_ID);
  await settleCancelledAbsent(h, h.database, run);
  assert.equal(recordsOutcome(h, WRITE_FIXTURE_RUN_ID).includes("cancelled"), true);
});
