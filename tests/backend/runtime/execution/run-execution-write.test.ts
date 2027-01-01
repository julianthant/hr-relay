import assert from "node:assert/strict";
import { it } from "vitest";
import { unresolvedSaveRefusal } from "../../../../src/backend/runtime/execution/run-execution-write.js";
import { WriteIntentRecordSchema, deriveWriteAuthorityReason } from "../../../../src/rules/write-safety/write-safety.js";
import { TaskError } from "../../../../src/workflow-kit/errors.js";
import { WRITE_FIXTURE_RUN_ID, WriteFixtureCommit } from "../../../support/fixtures/write-sequencer-contracts.js";
import { attemptingIntentFixture } from "../../../support/helpers/backend/write-sequencer-intent.js";

const attempting = WriteIntentRecordSchema.parse(attemptingIntentFixture(WRITE_FIXTURE_RUN_ID).intent);
const parked = WriteIntentRecordSchema.parse({ ...attempting, status: "parked", parkedCode: "unknown", message: "Synthetic unknown",
  authorityReason: deriveWriteAuthorityReason("recovery-probe-unknown", "probe", "synthetic") });
const otherRun = "00000000-0000-4000-8000-0000000000aa";
const refusal = (runId: string, saves: readonly (typeof parked)[]) => unresolvedSaveRefusal({ taskId: WriteFixtureCommit.id, runId }, saves, "stopped");

it("names the waiting save of another run", () => {
  const error = refusal(otherRun, [parked]);
  assert.ok(error instanceof TaskError);
  assert.equal(error.code, "EARLIER_SAVE_UNRESOLVED");
  assert.equal(error.earlierWriteIntentId, parked.writeIntentId);
});

it("names a foreign attempt before another waiting save", () => {
  const other = WriteIntentRecordSchema.parse({ ...parked, writeIntentId: otherRun });
  const error = refusal(otherRun, [other, attempting]);
  assert.ok(error instanceof TaskError);
  assert.equal(error.code, "EARLIER_SAVE_UNRESOLVED");
  assert.equal(error.earlierWriteIntentId, attempting.writeIntentId);
});

it.each([
  ["the run's own waiting save", WRITE_FIXTURE_RUN_ID, parked],
  ["the run's own attempt", WRITE_FIXTURE_RUN_ID, attempting],
] as const)("keeps the plain refusal for %s", (_name, runId, save) => {
  const error = refusal(runId, [save]);
  assert.ok(!(error instanceof TaskError));
  assert.equal(error.message, "stopped");
});
