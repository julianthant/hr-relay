import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { earlierSaveContext, earlierSaveOf } from "../../../src/backend/runs/queries/run-detail/failure-retry.js";
import { refuseOpenSubjectWrite } from "../../../src/backend/runtime/writes/write-sequencer.js";
import { UcpathCreateHire } from "../../../src/models/systems/ucpath/create-hire.js";
import { DateOnlySchema, ErrorCodeSchema, RunIdSchema } from "../../../src/rules/identity/ids.js";
import { TaskError } from "../../../src/workflow-kit/errors.js";
import { testRunService } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { createOnboardingWriteWorld } from "../../support/helpers/backend/onboarding-write-world.js";

const world = createOnboardingWriteWorld();
afterEach(world.cleanup);

it("blocks the same name after deletion despite corrected email and birth date and a saved proof", async () => {
  const h = await world.harness({}, {});
  const { envelope: { runId }, version } = await h.run();
  const service = testRunService(h.database, h.clock);
  assert.equal(service.delete({ runId, commandId: randomUUID(), expectedVersion: version }).state, "deleted");
  h.hire.rows.length = 0;
  const second = await h.run(false, { ...h.example, email: "corrected@example.test", dob: DateOnlySchema.parse("2001-02-03"), hirePosition: "87654321" });
  assert.equal(h.hire.events.filter(event => event === "commit:hire").length, 1);
  assert.deepEqual(h.database.authority.failures.listByRun(second.envelope.runId).map(row => row.code), ["EARLIER_SAVE_NOT_REVIEWED"]);
});

it("links a damaged checkpoint refusal to the earlier intent and preserves the read error", async () => {
  const h = await world.harness({}, { submitFailure: new Error("lost response") });
  await h.run();
  const { authority } = h.database;
  const [save] = authority.writeIntents.listBySystem("ucpath", "unresolved");
  assert.ok(save);
  const damage = new Error("run_checkpoints-row-output_digest-mismatch");
  const runCheckpoints = { ...authority.runCheckpoints, listByRunAttempt: () => { throw damage; } };
  assert.throws(() => refuseOpenSubjectWrite({ ...authority, runCheckpoints }, {
    commitContract: UcpathCreateHire, commitInput: { expectedName: h.example.expectedName }, system: "ucpath", key: "ucpath:hire|other@example.test|09/12/2026|87654321",
  }), error => error instanceof TaskError && error.code === "EARLIER_SAVE_UNRESOLVED" && error.earlierWriteIntentId === save.writeIntentId && error.cause === damage);
});

it("gives manual instructions when an attempting hire has a terminal or missing owner", async () => {
  const h = await world.harness({}, {});
  const run = await h.run();
  const { writeIntents } = h.database.authority;
  const [save] = writeIntents.listBySystem("ucpath", "recorded");
  assert.ok(save?.status === "committed");
  const reader = testRunService(h.database, h.clock);
  const failure = { code: ErrorCodeSchema.parse("EARLIER_SAVE_UNRESOLVED"), earlierWriteIntentId: save.writeIntentId };
  let runId = save.runId;
  const database = {
    withAuthorityReadSnapshot: h.database.withAuthorityReadSnapshot.bind(h.database),
    authority: { ...h.database.authority, writeIntents: { ...writeIntents, get: () => ({ ...save, status: "attempting" as const, runId }) } },
  };
  const earlier = () => earlierSaveOf({ database, reader }, failure);
  const ended = earlier();
  assert.equal(ended?.run?.runId, run.envelope.runId);
  assert.ok(ended?.state === "ended");
  assert.match(earlierSaveContext(ended, { writeState: "not-attempted" }), /Check UCPath\. If nothing was saved, hire the person there\./u);
  runId = RunIdSchema.parse(randomUUID());
  assert.deepEqual(earlier(), { ...ended, run: undefined });
  reader.read = () => {
    throw new Error("unreadable owner");
  };
  assert.deepEqual(earlier(), { ...ended, run: undefined });
  runId = run.envelope.runId;
  reader.read = () => ({ state: "present", disposition: "live", run: { ...run, lifecycle: { state: "queued" } } });
  assert.equal(earlier()?.state, "attempting");
});
