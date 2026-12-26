import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { earlierSaveBlocksRetry, earlierSaveContext, earlierSaveOf } from "../../../src/backend/runs/queries/run-detail/failure-retry.js";
import { DateOnlySchema, ErrorCodeSchema, RunIdSchema } from "../../../src/rules/identity/ids.js";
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

it.each(["committed", "parked"] as const)("stops on unreadable %s hire history without storing private exception values", async status => {
  const secrets = ["Fictional Quill", "quill@example.test", "1998-04-23", "partial-6721"];
  const reads: unknown[] = [];
  const h = await world.harness({}, status === "committed" ? {} : { submitFailure: new Error("lost response") }, undefined, {
    listByRunNodeAttempt: key => {
      reads.push(key);
      throw new SyntaxError(secrets.join(" "));
    },
  });
  const first = await h.run();
  const { authority } = h.database;
  const [save] = authority.writeIntents.listBySystem("ucpath", "recorded");
  assert.ok(save?.status === "committed" || save?.status === "parked");
  assert.equal(save.status, status);
  const key = { workflowId: save.workflowId, itemId: save.itemId, runId: first.envelope.runId, attempt: save.runAttempt, nodeId: "write-plan" };
  const [unrelated] = authority.runCheckpoints.listByRunAttempt(key.workflowId, key.itemId, key.runId, key.attempt);
  assert.ok(unrelated);
  assert.ok(authority.runCheckpoints.listByRunNodeAttempt({ ...key, nodeId: unrelated.nodeId }).some(row => row.runId === key.runId));
  assert.deepEqual(authority.runCheckpoints.listByRunNodeAttempt(key), []);
  h.hire.rows.length = 0;
  const second = await h.run(false, { ...h.example, hirePosition: "87654321" });
  assert.deepEqual(reads, [key]);
  assert.equal(h.hire.events.filter(event => event === "commit:hire").length, 1);
  const [failure] = authority.failures.listByRun(second.envelope.runId);
  assert.ok(failure);
  assert.equal(failure.code, "EARLIER_HIRE_UNREADABLE");
  assert.equal(failure.earlierWriteIntentId, save.writeIntentId);
  for (const secret of secrets) assert.equal(JSON.stringify(failure).includes(secret), false);
  assert.deepEqual(failure.debug?.causes, []);
  const earlier = earlierSaveOf({ database: h.database, reader: testRunService(h.database, h.clock) }, failure);
  assert.ok(earlier?.state === "unavailable");
  assert.equal(earlier.run?.runId, first.envelope.runId);
  assert.equal(earlierSaveBlocksRetry(earlier), true);
  assert.equal(earlierSaveContext(earlier, { writeState: "not-attempted" }),
    "Relay could not read an earlier hire record. Nothing was submitted. Do not file by hand until that record is settled.");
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
  assert.match(earlierSaveContext(ended, { writeState: "not-attempted" }), /Check both people in UCPath\. If they differ, file the intended hire there\./u);
  runId = RunIdSchema.parse(randomUUID());
  assert.deepEqual(earlier(), { ...ended, run: undefined });
  reader.read = () => {
    throw new Error("unreadable owner");
  };
  const unavailable = earlier();
  assert.ok(unavailable?.state === "unavailable");
  assert.equal(earlierSaveBlocksRetry(unavailable), true);
  assert.equal(unavailable.run, undefined);
  assert.equal(earlierSaveContext(unavailable, { writeState: "not-attempted" }),
    "Relay could not read the earlier run. Check again before retrying or filing by hand.");
  runId = run.envelope.runId;
  reader.read = () => ({ state: "present", disposition: "live", run: { ...run, lifecycle: { state: "queued" } } });
  assert.equal(earlier()?.state, "attempting");
});
