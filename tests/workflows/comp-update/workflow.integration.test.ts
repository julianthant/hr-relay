import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it, vi } from "vitest";
import { createWriteSequencer } from "../../../src/backend/runtime/writes/write-sequencer.js";
import { createNoteTimelineWriter } from "../../../src/backend/storage/events/note-timeline-writer.js";
import type { RunRecord } from "../../../src/models/run/record.js";
import { TransactionOutcomeSchema } from "../../../src/rules/write-safety/write-safety.js";
import { CompensationResultSchema } from "../../../src/models/workflows/comp-update/result.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { compensationWorkflow } from "../../../src/workflows/comp-update/workflow.js";
import { canonicalChildExecution } from "../../support/helpers/backend/canonical-child-execution.js";
import { createRunExecutorTestWorld } from "../../support/helpers/backend/run-executor-world.js";
import { sessionFactoryHarness } from "../../support/helpers/phase1f-executor-harness.js";
import { testRunLifecycle } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { retainedExecutorRun } from "../../support/fixtures/salary-cost-transfer/retained.js";
import { legacyCompensationResolution } from "../../support/fixtures/comp-update/legacy-resolution.js";
import { compensationExecutorDescriptor as descriptor, compensationExecutorFixture, syntheticSavedDescriptor } from "../../support/fixtures/comp-update/executor.js";
import { RUNTIME_PROFILE_ENV } from "../../../src/models/config/secrets.js";
import { workflowPreflightScope } from "../../../src/backend/runs/start/preflight-scope.js";
import { createStartPlanService } from "../../../src/backend/runs/commands/start-plan-service.js";
import { notificationDisplayContext } from "../../../src/backend/runs/queries/notification-display.js";
import { notificationRecordOf } from "../../support/helpers/backend/dashboard-harness.js";
import { readFixtureTimeline } from "../../support/helpers/storage/captured-logs.js";

const world = createRunExecutorTestWorld();
afterEach(world.cleanup);
afterEach(() => { vi.unstubAllEnvs(); });
async function setup(options: Parameters<typeof compensationExecutorFixture>[0] = {}, selected = options.syntheticSavedRecovery ? syntheticSavedDescriptor : descriptor) {
  const fixture = compensationExecutorFixture(options);
  const harness = await world.executorHarness({ descriptor: selected, stores: fixture.stores, sessions: sessionFactoryHarness({ ucpath: () => fixture.ucpath, "new-kronos": () => fixture.kronos }) });
  const { database, clock, path } = harness.authority;
  const sequencer = createWriteSequencer({ lifecycle: testRunLifecycle(database, clock), stores: harness.deps.stores, authority: database,
    sessions: harness.manager, emitter: harness.deps.emitter, clock, ids: { uuid: randomUUID }, scheduler: harness.scheduler, taskDeadlineMs: 60_000,
    operator: "local-operator", log: harness.deps.log });
  const taskNotes = createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock });
  const execution = canonicalChildExecution({ ...harness.deps, taskNotes, writeSequencer: sequencer }, database, path, {
    resolve: id => id === selected.id ? selected : undefined,
    options: { resolveParkedWrites: true, ...(options.staleAbsence === true ? { resolutionDescriptor: legacyCompensationResolution(descriptor) } : {}) },
  });
  const run = async (dryRun = false) => {
    clock.advanceWall(1);
    const input = { emplId: "10000001" };
    const queued = dryRun ? execution.start(selected, input, { dryRun }) : retainedExecutorRun(harness.authority, selected, input);
    const settled = await execution.execute(queued, world.SIGNAL);
    return { run: settled.run, lifecycle: settled.run?.lifecycle, result: database.authority.runResults.get(queued.envelope.runId),
      failures: database.authority.failures.listByRun(queued.envelope.runId), intents: database.authority.writeIntents.listByRun(queued.envelope.runId) };
  };
  return { ...fixture, run, execution, database, clock };
}

it("comp-update/transaction — files one independently verified compensation transaction and reuses its exact receipt", async () => {
  const f = await setup(), first = await f.run();
  assert.deepEqual(first.failures, []);
  const result = CompensationResultSchema.parse(first.result?.result.value);
  assert.equal(result.state, "saved");
  assert.equal(first.intents[0]?.taskId, "ucpath/submit-compensation");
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

it("keeps compensation values in the plan and only their provenance in dry-run spans", async () => {
  const f = await setup({ preview: true });
  const { run } = await f.run(true);
  assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
  const plan = f.database.authority.runCheckpoints.latest("comp-update", run.envelope.itemId, "compensation-plan");
  const stored = JSON.stringify(plan?.output.value);
  assert.match(stored, /10000001/u);
  assert.match(stored, /Lee, Jordan/u);
  assert.match(stored, /"oldRate":18[,}]/u);
  assert.match(stored, /"newRate":18\.25/u);
  assert.match(stored, /Pay Increase to/u);
  const records = readFixtureTimeline(f.database);
  const observations = records.flatMap(({ payload }) => payload.kind === "span" && payload.event.t === "data.observed" ? [payload.event] : []);
  for (const [task, field] of [
    ["ucpath/read-compensation-eligibility", "emplId"], ["new-kronos/read-compensation-work-history", "expectedName"],
    ["workflow:comp-update/read-transaction-plan", "target.oldRate"], ["workflow:comp-update/read-transaction-plan", "target.newRate"],
    ["workflow:comp-update/read-transaction-plan", "target.comments"], ["ucpath/stage-compensation", "staged.displayedName"],
  ]) {
    const observation = observations.find(event => event.taskId === task && event.points.some(point => point.field === field));
    assert.ok(observation?.observedAt && observation.spanPath && observation.nodeId);
    const value = observation.points.find(point => point.field === field)?.values[0];
    assert.ok(value?.state === "redacted" && value.transform === "drop" && value.key === field);
  }
  assert.doesNotMatch(JSON.stringify(records), /10000001|Lee, Jordan|Pay Increase to|"value":"?18(?:\.25)?"?[,}]|\$18\.25/u);
});

it.each([undefined, "Lee, Jordan"])("hides the failed compensation dry-run subject with display name %s", async displayName => {
  const f = await setup({ lastDateWorked: "08/04/2026" });
  const { run } = await f.run(true);
  assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
  const notice = notificationRecordOf({ seed: 1, title: "Run failed", lastSeenAt: run.updatedAt });
  const context = notificationDisplayContext({ ...notice, links: [{ kind: "run", runId: run.envelope.runId }] }, {
    read: () => ({ state: "present", disposition: "live", run: { ...run, displayName } }),
    descriptor: () => descriptor, receipt: () => undefined, command: () => undefined,
    checkpoints: f.database.authority.runCheckpoints, runStateFacts: f.database.authority.runStateFacts,
    presentation: { listCheckpoints: () => [], listGateResults: () => [] },
  });
  const workflow = run.runNumber === undefined ? descriptor.label : `${descriptor.label} ${run.runNumber}`;
  assert.deepEqual(context, { state: "workflow-only", workflow });
});

it.each(["lost", "missing", "wrong-detail", "verify-wrong-detail"] as const)("parks an uncertain post-submit %s outcome and refuses another click", async afterSubmit => {
  const f = await setup({ afterSubmit }), first = await f.run();
  assert.equal(first.intents[0]?.status, "parked");
  if (afterSubmit === "verify-wrong-detail") assert.equal(f.events.filter(event => event === "receipt").length, 2);
  await assert.rejects(f.run(true), /active-run-exists/u);
  assert.equal(f.events.filter(event => event === "submit").length, 1);
});

it.each(["date", "position"] as const)("refuses a different %s after a settled reservation instead of reporting a reused receipt as success", async change => {
  const f = await setup();
  const first = await f.run();
  assert.deepEqual(first.failures, []);
  if (change === "date") f.changeDate();
  else f.changePosition();
  const next = await f.run();
  assert.equal(next.lifecycle?.state, "terminal");
  assert.ok(next.failures.some(failure => failure.summary.includes("Reconcile")));
  assert.equal(CompensationResultSchema.safeParse(next.result?.result.value).success, false);
  assert.equal(f.events.filter(event => event === "submit").length, 1);
});


it("refuses a NEW PayPath page before prepare, fence or submit", async () => {
  const f = await setup({ initialAbsence: false }), first = await f.run();
  assert.equal(first.intents.length, 0);
  assert.ok(first.failures.length);
  assert.deepEqual(f.events, ["eligibility", "timecard", "probe"]);
});

function resolutionCommand(f: Awaited<ReturnType<typeof setup>>, parked: RunRecord, type: "resolve-write-absent" | "recheck-write" | "saved") {
  assert.ok(parked.lifecycle.state === "parked-write");
  const intent = f.database.authority.writeIntents.get(parked.lifecycle.writeIntentId);
  assert.ok(intent?.status === "parked");
  f.clock.advanceWall(1);
  return { commandId: randomUUID(), requestedAt: f.clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard",
    family: "run", type: type === "saved" ? "recheck-write" : type, target: { runId: parked.envelope.runId, expectedVersion: parked.version, writeIntentId: intent.writeIntentId,
      intentGeneration: intent.generation, writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest },
    payload: { occurrenceKeyDigest: intent.idempotencyKeyDigest, ...(type === "saved" ? { operatorConfirmedSaved: true } : {}) } };
}

async function verifyAbsentRefusal(staleAbsence: boolean) {
  const f = await setup({ afterSubmit: "lost", staleAbsence }), first = await f.run();
  const intent = first.intents[0], parked = first.run;
  assert.ok(intent?.status === "parked" && parked?.lifecycle.state === "parked-write");
  const attempts = f.database.authority.writeAttempts.listByIntent(intent.writeIntentId);
  const result = f.execution.kernel.execute(resolutionCommand(f, parked, "resolve-write-absent"));
  let pending = parked;
  if (staleAbsence) {
    assert.equal(result.state, "applied");
    const before = [...f.events];
    const resumed = await f.execution.execute(parked, world.SIGNAL);
    assert.equal(resumed.run?.lifecycle.state, "parked-write");
    assert.deepEqual(f.events, before);
    assert.deepEqual(f.database.authority.writeAttempts.listByIntent(intent.writeIntentId), attempts);
    assert.ok(resumed.run);
    pending = resumed.run;
  } else {
    assert.ok(result.state === "rejected" && result.code === "policy-refused");
    assert.deepEqual(f.database.authority.runs.get(parked.envelope.runId), parked);
    assert.deepEqual(f.database.authority.writeIntents.get(intent.writeIntentId), intent);
    assert.equal(f.events.includes("probe"), false);
  }
  const offset = f.events.length;
  assert.equal(f.execution.kernel.execute(resolutionCommand(f, pending, "recheck-write")).state, "applied");
  const rechecked = await f.execution.execute(pending, world.SIGNAL);
  assert.equal(rechecked.run?.lifecycle.state, "parked-write");
  assert.deepEqual(f.events.slice(offset), [staleAbsence ? "synthetic-independent-absence" : "probe"]);
  if (staleAbsence) assert.equal(f.events.filter(event => event === "synthetic-independent-absence").length, 2);
  else assert.equal(f.events.filter(event => event === "probe").length, 1);
  assert.equal(f.database.authority.writeIntents.get(intent.writeIntentId)?.status, "parked");
  assert.deepEqual(f.database.authority.writeAttempts.listByIntent(intent.writeIntentId), attempts);
  assert.equal(f.events.filter(event => event === "submit").length, 1);
  await assert.rejects(f.run(true), /active-run-exists/u);
  assert.equal(f.events.filter(event => event === "submit").length, 1);
}

it("keeps a lost compensation attempt parked through the actual absent-resolution command and resumed probe", async () => verifyAbsentRefusal(false));
it("refuses a previously queued absence request even when synthetic negative evidence is available", async () => verifyAbsentRefusal(true));

it("recovers a lost compensation submission on an independently observed matching positive receipt", async () => {
  const plain = await setup({ afterSubmit: "lost", recoverPositive: true });
  const lost = await plain.run();
  assert.ok(lost.run?.lifecycle.state === "parked-write");
  const attempts = plain.database.authority.writeAttempts.listByIntent(lost.intents[0].writeIntentId);
  assert.equal(plain.execution.kernel.execute(resolutionCommand(plain, lost.run, "recheck-write")).state, "applied");
  const checked = await plain.execution.execute(lost.run, world.SIGNAL);
  assert.ok(checked.run?.lifecycle.state === "parked-write");
  assert.match(checked.run.lifecycle.message, /cannot tell if this run saved it/u);
  assert.deepEqual(plain.database.authority.writeAttempts.listByIntent(lost.intents[0].writeIntentId), attempts);
  assert.equal(plain.events.filter(event => event === "submit").length, 1);
  assert.equal(plain.events.filter(event => event === "probe").length, 1);

  const f = await setup({ afterSubmit: "lost", recoverPositive: true, syntheticSavedRecovery: true }), first = await f.run();
  const intent = first.intents[0], parked = first.run;
  assert.ok(intent?.status === "parked" && parked?.lifecycle.state === "parked-write");
  assert.equal(f.execution.kernel.execute(resolutionCommand(f, parked, "saved")).state, "applied");
  const resumed = await f.execution.execute(parked, world.SIGNAL);
  assert.ok(resumed.run?.lifecycle.state === "terminal" && resumed.run.lifecycle.outcome === "done");
  assert.equal(intent.taskId, "ucpath/submit-compensation");
  const publication = f.database.authority.writeIntents.getPublication(intent.writeIntentId);
  assert.ok(publication);
  assert.equal(TransactionOutcomeSchema.parse(publication.checkpoint.output.value).proofSource, "operator-attestation");
  assert.equal(f.events.filter(event => event === "probe").length, 1);
  assert.equal(f.database.authority.writeIntents.get(intent.writeIntentId)?.status, "committed");
  assert.equal(f.database.authority.writeAttempts.listByIntent(intent.writeIntentId).length, 1);
  assert.equal(f.events.filter(event => event === "submit").length, 1);
});

it.each([
  { lastDateWorked: "06/10/2026" }, { lastDateWorked: "08/04/2026" },
  { lastClockInDate: "06/10/2026" }, { lastClockInDate: "08/04/2026" },
])("rejects returned evidence outside matching timecard labels %j", async options => {
  const f = await setup(options);
  const run = await f.run(true);
  assert.ok(run.failures.length > 0);
  assert.deepEqual(f.events, ["eligibility", "timecard"]);
  assert.equal(run.intents.length, 0);
});

it.each(["staging", "production"])("refuses dry-run planning and reviewed Start on %s", async profile => {
  vi.stubEnv(RUNTIME_PROFILE_ENV, "development");
  const selected = compileWorkflow(compensationWorkflow).descriptor;
  const { database, clock, execution } = await setup({}, selected);
  const active = database.authority.runtimeConfig.get();
  assert.ok(active);
  const planner = createStartPlanService({ authority: database, authorityRead: database, descriptors: { resolve: () => selected },
    clock, ids: { uuid: randomUUID }, planTtlMs: 600_000, plannedBy: "local-operator",
    configFingerprint: active.configFingerprint, configSnapshotId: active.configSnapshotId });
  const input = { workflowId: selected.id, submissions: [{ emplId: "10000001" }], dryRun: true, selectedStepKeys: selected.timeline.map(step => step.key) };
  const plan = planner.plan(input);
  assert.equal(plan.planned.length, 1);
  vi.stubEnv(RUNTIME_PROFILE_ENV, profile);
  assert.throws(() => planner.plan(input), /only available in development/u);
  const result = execution.kernel.execute({ commandId: randomUUID(), family: "start", type: "start-run", source: "dashboard",
    requestedBy: "local-operator", requestedAt: clock.now().toISOString(), target: { workflowId: selected.id,
      startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints });
  assert.ok(result.state === "rejected" && result.code === "RUN_START_READINESS_BLOCKED");
  assert.equal(database.authority.startPlans.get(plan.startPlanId)?.consumedBy, undefined);
  assert.deepEqual(database.authority.runs.listByWorkflow(selected.id), []);
});

it.each(["staging", "production"])("refuses a queued development dry run in a fresh %s executor", async profile => {
  vi.stubEnv(RUNTIME_PROFILE_ENV, "development");
  const selected = compileWorkflow(compensationWorkflow).descriptor;
  const f = await setup({}, selected);
  const queued = f.execution.start(selected, { emplId: "10000001" }, { dryRun: true });
  vi.stubEnv(RUNTIME_PROFILE_ENV, profile);
  assert.throws(() => workflowPreflightScope(selected, queued.envelope), /only available in development/u);
  const restarted = f.execution.freshExecutor();
  const settled = await restarted.execute(queued, world.SIGNAL);
  assert.ok(settled.run?.lifecycle.state === "terminal" && settled.run.lifecycle.outcome === "failed");
  const failures = f.database.authority.failures.listByRun(queued.envelope.runId);
  assert.match(failures[0].summary, /only available in development/u);
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(queued.envelope.runId), []);
});
