import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { createWriteSequencer } from "../../../src/backend/runtime/writes/write-sequencer.js";
import { createNoteTimelineWriter } from "../../../src/backend/storage/events/note-timeline-writer.js";
import { CompensationResultSchema } from "../../../src/models/workflows/comp-update/result.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { compensationWorkflow } from "../../../src/workflows/comp-update/workflow.js";
import { canonicalChildExecution } from "../../support/helpers/backend/canonical-child-execution.js";
import { createRunExecutorTestWorld } from "../../support/helpers/backend/run-executor-world.js";
import { sessionFactoryHarness } from "../../support/helpers/phase1f-executor-harness.js";
import { testRunLifecycle } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { compensationExecutorFixture } from "../../support/fixtures/comp-update/executor.js";

const world = createRunExecutorTestWorld();
afterEach(world.cleanup);
const descriptor = compileWorkflow(compensationWorkflow).descriptor;
async function setup(options: Parameters<typeof compensationExecutorFixture>[0] = {}) {
  const fixture = compensationExecutorFixture(options);
  const harness = await world.executorHarness({ descriptor, sessions: sessionFactoryHarness({ ucpath: () => fixture.ucpath, "new-kronos": () => fixture.kronos }) });
  const { database, clock, path } = harness.authority;
  const sequencer = createWriteSequencer({ lifecycle: testRunLifecycle(database, clock), stores: harness.deps.stores, authority: database,
    sessions: harness.manager, emitter: harness.deps.emitter, clock, ids: { uuid: randomUUID }, scheduler: harness.scheduler, taskDeadlineMs: 60_000,
    operator: "local-operator", log: harness.deps.log });
  const taskNotes = createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock });
  const execution = canonicalChildExecution({ ...harness.deps, taskNotes, writeSequencer: sequencer }, database, path, id => id === descriptor.id ? descriptor : undefined);
  const run = async (dryRun = false) => {
    clock.advanceWall(1);
    const queued = execution.start(descriptor, { emplId: "10000001" }, { dryRun });
    const settled = await execution.execute(queued, world.SIGNAL);
    return { lifecycle: settled.run?.lifecycle, result: database.authority.runResults.get(queued.envelope.runId),
      failures: database.authority.failures.listByRun(queued.envelope.runId), intents: database.authority.writeIntents.listByRun(queued.envelope.runId) };
  };
  return { ...fixture, run };
}

it("comp-update/transaction — files one independently verified compensation transaction and reuses its exact receipt", async () => {
  const f = await setup(), first = await f.run();
  assert.deepEqual(first.failures, []);
  const result = CompensationResultSchema.parse(first.result?.result.value);
  assert.equal(result.state, "saved");
  assert.equal(first.intents[0]?.idempotencyKey, "ucpath:paypath-compensation|10000001|0");
  const again = await f.run();
  assert.deepEqual(again.failures, []);
  const reused = CompensationResultSchema.parse(again.result?.result.value);
  assert.ok(reused.state === "saved" || reused.state === "already-filed");
  if (result.state === "saved") assert.deepEqual(reused.receipt, result.receipt);
  assert.equal(f.events.filter(event => event === "submit").length, 1);
});

it("comp-update/eligibility — stops before Kronos or PayPath without an eligible job", async () => {
  const f = await setup({ noJob: true }), run = await f.run();
  assert.deepEqual(run.failures, []);
  assert.deepEqual(CompensationResultSchema.parse(run.result?.result.value), { state: "ineligible", reason: "no-active-job" });
  assert.deepEqual(f.events, ["eligibility"]);
});

it.each([{ noHours: true }, { oldClockIn: true }])("comp-update/work-history — stops before PayPath when work evidence requires review %j", async options => {
  const f = await setup(options), run = await f.run();
  assert.deepEqual(run.failures, []);
  assert.equal(CompensationResultSchema.parse(run.result?.result.value).state, "needs-review");
  assert.deepEqual(f.events, ["eligibility", "timecard"]);
});

it("prepares both tabs in dry run without any reservation or submit", async () => {
  const f = await setup(), run = await f.run(true);
  assert.deepEqual(run.failures, []);
  assert.equal(run.intents.length, 0);
  assert.equal(f.events.includes("prepare"), true);
  assert.equal(f.events.includes("submit"), false);
});

it.each(["lost", "missing"] as const)("parks an uncertain post-submit %s outcome and refuses another click", async afterSubmit => {
  const f = await setup({ afterSubmit }), first = await f.run();
  assert.equal(first.intents[0]?.status, "parked");
  await assert.rejects(f.run(), /active-run-exists/u);
  assert.equal(f.events.filter(event => event === "submit").length, 1);
});

it.each(["date", "position"] as const)("refuses a different %s after a settled reservation instead of reporting a reused receipt as success", async change => {
  const f = await setup();
  const first = await f.run();
  assert.deepEqual(first.failures, []);
  if (change === "date") f.changeDate(); else f.changePosition();
  const next = await f.run();
  assert.equal(next.lifecycle?.state, "terminal");
  assert.ok(next.failures.some(failure => failure.summary.includes("Reconcile")));
  assert.equal(CompensationResultSchema.safeParse(next.result?.result.value).success, false);
  assert.equal(f.events.filter(event => event === "submit").length, 1);
});
