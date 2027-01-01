import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { withTriggersDropped } from "../../support/fixtures/storage/predecessor-worker-custody.js";
import { OnboardingReadWritePlan } from "../../../src/models/workflows/onboarding/read-write-plan.js";
import { UcpathCreateHire } from "../../../src/models/systems/ucpath/create-hire.js";
import { refuseOpenSubjectWrite } from "../../../src/backend/runtime/writes/write-sequencer.js";
import { TaskError } from "../../../src/workflow-kit/errors.js";
import { afterEach, it } from "vitest";
import { earlierSaveBlocksRetry, earlierSaveContext, earlierSaveOf } from "../../../src/backend/runs/queries/run-detail/failure-retry.js";
import { DateOnlySchema, ErrorCodeSchema, RunIdSchema, WriteIntentIdSchema } from "../../../src/rules/identity/ids.js";
import { testRunService } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { createOnboardingWriteWorld } from "../../support/helpers/backend/onboarding-write-world.js";

const world = createOnboardingWriteWorld({ hireOnly: true });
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
  assert.deepEqual(authority.runCheckpoints.listByRunNodeAttempt({ ...key, attempt: key.attempt + 1 }), []);
  assert.deepEqual(authority.runCheckpoints.listByRunNodeAttempt({ ...key, nodeId: "unrelated-plan" }), []);
  const [plan] = authority.runCheckpoints.listByRunNodeAttempt(key);
  assert.ok(plan);
  assert.equal(OnboardingReadWritePlan.output.parse(plan.output.value).hire.employee.email, h.example.email);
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
    "Relay could not read earlier hire history. Ask support to repair it before starting this hire again.");
});

it("gives manual instructions when an attempting hire has a terminal or missing owner", async () => {
  const h = await world.harness({}, {});
  const run = await h.run();
  const { writeIntents } = h.database.authority;
  const [save] = writeIntents.listBySystem("ucpath", "recorded");
  assert.ok(save?.status === "committed");
  const reader = testRunService(h.database, h.clock);
  const failure = { runId: run.envelope.runId, code: ErrorCodeSchema.parse("EARLIER_SAVE_UNRESOLVED"), earlierWriteIntentId: save.writeIntentId };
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
    "Relay could not check the earlier run. Ask support to check the save.");
  runId = run.envelope.runId;
  reader.read = () => ({ state: "present", disposition: "live", run: { ...run, lifecycle: { state: "queued" } } });
  assert.equal(earlier()?.state, "attempting");
});

it.each(["write_attempts", "run_checkpoints"])("keeps private text from damaged %s out of another hire and its logs", async table => {
  const h = await world.harness({}, {});
  const first = await h.run();
  const { authority } = h.database;
  const [save] = authority.writeIntents.listBySystem("ucpath", "recorded");
  assert.ok(save?.status === "committed");
  const secret = "invented-private-quill-6721";
  const raw = new DatabaseSync(h.path);
  try {
    withTriggersDropped(raw, [table], () => {
      const result = table === "write_attempts"
        ? raw.prepare("UPDATE write_attempts SET payload_json=json_set(payload_json, ?, 1) WHERE id=?").run(`$."${secret}"`, save.currentAttemptId)
        : raw.prepare("UPDATE run_checkpoints SET payload_json=json_set(payload_json, ?, 1) WHERE run_id=? AND node_id='hire-create'").run(`$."${secret}"`, save.runId);
      assert.equal(result.changes, 1);
    });
  } finally {
    raw.close();
  }
  assert.throws(() => authority.writeIntents.get(save.writeIntentId), new RegExp(secret, "u"));
  const input = { ...h.example, email: "another@example.test", firstName: "Another", expectedName: `Another ${h.example.lastName}` };
  if (table === "write_attempts") {
    assert.throws(() => refuseOpenSubjectWrite(authority, { commitContract: UcpathCreateHire, commitInput: input, system: "ucpath", key: "another" }),
      (error: unknown) => error instanceof TaskError && error.code === "EARLIER_HIRE_UNREADABLE" && error.cause === undefined && !error.message.includes(secret));
    await assert.rejects(h.run(false, input), (error: unknown) => error instanceof Error && error.message === "restore-write-attempt-record-invalid" && error.cause === undefined);
    assert.equal(h.hire.events.filter(event => event === "commit:hire").length, 1);
    using repair = new DatabaseSync(h.path);
    withTriggersDropped(repair, [table], () => {
      const update = repair.prepare("UPDATE write_attempts SET payload_json=json_remove(payload_json, ?), created_at=? WHERE id=?");
      assert.equal(update.run(`$."${secret}"`, secret, save.currentAttemptId).changes, 1);
    });
    assert.throws(() => authority.writeIntents.get(save.writeIntentId), /write_attempts-row-created_at-mismatch/u);
  }
  const second = await h.run(false, input);
  const [failure] = authority.failures.listByRun(second.envelope.runId);
  assert.ok(failure);
  assert.equal(failure.code, "EARLIER_HIRE_UNREADABLE");
  assert.equal(failure.transient, false);
  assert.equal(failure.earlierWriteIntentId, save.writeIntentId);
  assert.deepEqual(failure.debug?.causes, []);
  const earlier = earlierSaveOf({ database: h.database, reader: testRunService(h.database, h.clock) }, failure);
  assert.equal(earlier?.state, "unavailable");
  assert.equal(earlier?.run?.runId, first.envelope.runId);
  assert.equal(earlierSaveBlocksRetry(earlier), true);
  const published = JSON.stringify([failure, earlier, h.logs()]);
  assert.equal(published.includes(secret), false);
  assert.doesNotMatch(published, /write_attempts-row-created_at-mismatch/u);
  assert.equal(h.hire.events.filter(event => event === "commit:hire").length, 1);
});

it.each([true, false])("waits for every matching attempt even after the other save settles, attempt first %s", async attemptFirst => {
  const h = await world.harness({}, { submitFailure: new Error("lost response") });
  const run = await h.run();
  const { authority } = h.database;
  const [parked] = authority.writeIntents.listBySystem("ucpath", "recorded");
  assert.ok(parked?.status === "parked");
  const active = { ...parked, status: "attempting" as const, writeIntentId: WriteIntentIdSchema.parse(randomUUID()), runId: RunIdSchema.parse(randomUUID()),
    idempotencyKey: parked.idempotencyKey.replace("09/11/2026", "09/10/2026") };
  const records = attemptFirst ? [active, parked] : [parked, active];
  const writeIntents = { ...authority.writeIntents, listBySystem: () => records, listUnresolved: () => records };
  const database = { authority: { ...authority, writeIntents }, withAuthorityReadSnapshot: h.database.withAuthorityReadSnapshot.bind(h.database) };
  const commitInput = { employee: { email: h.example.email }, expectedName: h.example.expectedName };
  assert.throws(() => refuseOpenSubjectWrite(database.authority, { commitContract: UcpathCreateHire, commitInput, system: "ucpath", key: "different" }),
    error => error instanceof TaskError && error.earlierWriteIntentId === active.writeIntentId);
  const failure = { code: ErrorCodeSchema.parse("EARLIER_SAVE_UNRESOLVED"), taskId: UcpathCreateHire.id, earlierWriteIntentId: parked.writeIntentId };
  const reader = testRunService(h.database, h.clock);
  const read = reader.read.bind(reader);
  reader.read = id => id === active.runId
    ? { state: "present", disposition: "live", run: { ...run, envelope: { ...run.envelope, runId: active.runId }, lifecycle: { state: "queued" } } }
    : read(id);
  const check = () => {
    const shown = earlierSaveOf({ database, reader }, failure);
    assert.ok(shown?.state === "attempting");
    assert.equal(shown.run?.runId, active.runId);
    assert.equal(earlierSaveBlocksRetry(shown), true);
    assert.doesNotMatch(earlierSaveContext(shown, { writeState: "not-attempted" }), /file|retry/iu);
  };
  check();
  records.splice(records.indexOf(parked), 1);
  const settled = await world.harness({}, {});
  await settled.run();
  const [committed] = settled.database.authority.writeIntents.listBySystem("ucpath", "recorded");
  assert.ok(committed?.status === "committed");
  writeIntents.get = () => ({ ...committed, writeIntentId: parked.writeIntentId });
  check();
  reader.read = id => {
    if (id !== active.runId) return read(id);
    throw new Error("unreadable second owner");
  };
  const unavailable = earlierSaveOf({ database, reader }, failure);
  assert.ok(unavailable?.state === "unavailable");
  assert.equal(earlierSaveBlocksRetry(unavailable), true);
  assert.doesNotMatch(earlierSaveContext(unavailable, { writeState: "not-attempted" }), /file|retry/iu);
});

it.each([true, false])("checks each possible hire before giving filing advice, parked first %s", async parkedFirst => {
  const h = await world.harness({}, { submitFailure: new Error("lost response") });
  const run = await h.run();
  const other = await world.harness({}, {});
  await other.run();
  const [parked] = h.database.authority.writeIntents.listBySystem("ucpath", "recorded");
  const [saved] = other.database.authority.writeIntents.listBySystem("ucpath", "recorded");
  assert.ok(parked?.status === "parked" && saved?.status === "committed");
  const id = WriteIntentIdSchema.parse(randomUUID());
  const second = { ...parked, writeIntentId: id };
  const plan = h.database;
  const reader = testRunService(h.database, h.clock);
  const failure = { runId: run.envelope.runId, code: ErrorCodeSchema.parse("EARLIER_SAVE_UNRESOLVED"), taskId: UcpathCreateHire.id, earlierWriteIntentId: parked.writeIntentId };
  const { authority } = plan;
  const check = (records: ReturnType<typeof authority.writeIntents.listBySystem>, complete: boolean) => {
    const writeIntents = { ...authority.writeIntents, listBySystem: () => records };
    const runCheckpoints = complete ? authority.runCheckpoints : { ...authority.runCheckpoints, listByRunNodeAttempt: () => [] };
    const database = { authority: { ...authority, writeIntents, runCheckpoints },
      withAuthorityReadSnapshot: h.database.withAuthorityReadSnapshot.bind(h.database) };
    const shown = earlierSaveOf({ database, reader }, failure);
    assert.ok(shown);
    assert.equal(earlierSaveBlocksRetry(shown), true);
    assert.equal(earlierSaveContext(shown, { writeState: "not-attempted" }),
      "Several earlier saves may match, so check each one in UCPath first and confirm this hire is separate and still missing.");
  };
  for (const next of [second, { ...saved, writeIntentId: id }]) {
    check(parkedFirst ? [parked, next] : [next, parked], true);
  }
  check([parked], false);
  const single = earlierSaveOf({ database: plan, reader }, failure);
  assert.equal(single?.state, "waiting");
});
