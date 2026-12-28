import * as passive from "../../../../src/rules/workflow/read-replay.js";
import * as installed from "../../../../src/backend/runs/lifecycle/held-check-retry.js";
import { taskStoreRegistry } from "../../../../src/backend/app/registries/task-registry.js";
import { RunCheckpointRecordSchema } from "../../../../src/models/workflow/checkpoint.js";
import { contradictoryRead, changedRead, substituteCheckpoint, earlierAnswerDamage, refuseDamagedHistory,
  interruptedBinding, rejectChangedRead, rejectCheckDamage, requireReplayProof, OTHER_EID } from "../../../support/helpers/backend/held-check-replays.js";
import { timelineCheckpointReference } from "../../../../src/models/events/timeline.js";
import { PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { WORK_CONTROL_POLL_MS } from "../../../../src/backend/runtime/workers/worker-loop.js";
import { queuedCheckControl } from "../../../../src/backend/runs/lifecycle/held-write-recheck.js";
import { coldPreflightRecheckPort } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { operatorEdit, resumeCheck, pauseAtPrerequisite, recoverInterruptedCheck, requireTaskProof } from "../../../support/helpers/backend/held-check-interrupts.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it, vi } from "vitest";
import { StepOmissionsSchema } from "../../../../src/models/workflow/step-omission.js";
import { rebuildCommitInput } from "../../../../src/backend/runtime/writes/write-resolution-binding.js";
import type { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";
import { WriteIntentRecordSchema } from "../../../../src/rules/write-safety/write-safety.js";
import { aliasReadWriteFixture, conditionalReadFixture, prerequisiteWriteFixture, singleReadWriteFixture } from "../../../support/fixtures/write-prerequisite-fixtures.js";
import { absentProbeEvidence, unknownProbeVerdict, WRITE_FIXTURE_EID, WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { writeFixtureTransactionNode } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { reachedHooks } from "../../../support/helpers/backend/reached-hooks.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { attemptingIntentFixture } from "../../../support/helpers/backend/write-sequencer-intent.js";

const { cleanup, roundTrip, parkedIntent, resolutionCommand } = createParkedWriteRoundTripTestWorld();
const receipt = { transactionId: "T123456", documentNumber: WRITE_FIXTURE_EID };
const { hook, assertReached } = reachedHooks();
afterEach(async () => {
  try {
    await cleanup();
  } finally {
    assertReached();
  }
});

async function prerequisiteWorld(replay: "checkpoint" | "always-rerun", binding?: ReturnType<typeof interruptedBinding>) {
  const source = { eid: String(WRITE_FIXTURE_EID) };
  const { commit, descriptor } = prerequisiteWriteFixture(replay, () => source.eid, undefined, binding?.prepare.bind(binding));
  const h = await roundTrip(descriptor, undefined, descriptor, commit);
  const request = (type: "recheck-write" | "resolve-write-absent", runId: string = WRITE_FIXTURE_RUN_ID) => {
    const intent = parkedIntent(h.database);
    const run = h.database.authority.runs.get(runId);
    assert.ok(run?.lifecycle.state === "parked-write" && intent.status === "parked");
    assert.equal(h.kernel.execute(resolutionCommand(type, { runId: run.envelope.runId, expectedVersion: run.version,
      writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {})).state, "applied");
    h.world.events.length = 0;
  };
  return { h, source, descriptor, request };
}

async function parkedRetry(manual: boolean) {
  const { h, descriptor, request } = await prerequisiteWorld(manual ? "always-rerun" : "checkpoint");
  const omitted = manual ? StepOmissionsSchema.parse([{ step: "eligible", facts: {} }]) : undefined;
  h.enqueue(undefined, 1, omitted);
  h.world.probeResults.push(new Error("Synthetic read failure before the first fence"));
  assert.equal((await h.resume()).outcomes[0]?.state, "failed");
  const { runs, runCheckpoints } = h.database.authority;
  const failed = runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(failed?.lifecycle.state === "terminal");
  const { workflow, itemId, runId } = failed.envelope;
  const original = runCheckpoints.listByRunAttempt(workflow, itemId, runId, 1).find(row => row.nodeId === "eligible");
  assert.ok(original);
  assert.equal(original.assertion?.step, manual ? "eligible" : undefined);
  const retry = h.kernel.execute({ commandId: randomUUID(), requestedBy: "local-operator", source: "dashboard", family: "run", type: "retry",
    requestedAt: h.clock.now().toISOString(), target: { runId, expectedVersion: failed.version } });
  assert.equal(retry.state, "applied");
  const next = runs.listByWorkflow(workflow).find(row => row.envelope.retryOf === runId);
  assert.ok(next);
  h.world.probeResults.push(absentProbeEvidence(h.clock.now().toISOString()));
  h.world.afterCommitClickBeforeTaskSettlement = async () => { throw new Error("Synthetic lost save response"); };
  assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
  delete h.world.afterCommitClickBeforeTaskSettlement;
  assert.equal(h.world.events.filter(event => event.startsWith("commit-click:")).length, 1);
  const nextRunId = next.envelope.runId;
  assertRetryCheckpoint(h.database, { nextRunId, runId, manual });
  return { h, descriptor, request, runId: nextRunId };
}

function assertRetryCheckpoint(database: AuthorityDatabase, { nextRunId, runId, manual }: { nextRunId: string; runId: string; manual: boolean }) {
  const { timelineEvents, runCheckpoints } = database.authority;
  const events = timelineEvents.page({ runId: nextRunId, limit: 100 });
  const retained = events.find(({ payload }) => (payload.kind === "checkpoint-recorded" || payload.kind === "checkpoint-replayed")
    && payload.checkpoint.nodeId === "eligible")?.payload;
  assert.ok(retained?.kind === "checkpoint-recorded" || retained?.kind === "checkpoint-replayed");
  assert.equal(retained.kind, manual ? "checkpoint-recorded" : "checkpoint-replayed");
  assert.equal(retained.checkpoint.runId, manual ? nextRunId : runId);
  if (manual) assert.equal(runCheckpoints.get(retained.checkpoint)?.assertion?.step, "eligible");
}

describe("a write keeps the prerequisites of its original attempt", () => {
  it("settles Saved on a retry with an earlier run's checkpoint prerequisite and submits nothing again", async () => {
    const { h, request, runId } = await parkedRetry(false);
    request("recheck-write", runId);
    h.world.probeResults.push({ state: "present", proof: receipt });
    const resumed = (await h.resume()).outcomes[0];
    const intent = parkedIntent(h.database);
    assert.equal(resumed?.state, "done", intent.status === "parked" ? intent.message : "Expected the run to finish.");
    assert.equal(intent.status, "committed");
    assert.equal(intent.generation, 1);
    assert.deepEqual(h.world.events, ["probe"]);
  });

  it("permits Not saved after a retry records the prerequisite marked done by hand in an earlier run", async () => {
    const { h, request, runId } = await parkedRetry(true);
    request("resolve-write-absent", runId);
    h.world.commitOutput = receipt;
    h.world.probeResults.push(absentProbeEvidence(h.clock.now().toISOString()));
    const resumed = (await h.resume()).outcomes[0];
    const intent = parkedIntent(h.database);
    assert.equal(resumed?.state, "done", intent.status === "parked" ? intent.message : "Expected the run to finish.");
    assert.equal(intent.status, "committed");
    assert.equal(intent.generation, 2);
    assert.equal(h.world.events.filter(event => event.startsWith("commit-click:")).length, 1);
  });

  it.each(["checkpoint", "always-rerun"] as const)("parks Not saved without a read when a %s prerequisite was substituted", async replay => {
    const { h, source, request } = await prerequisiteWorld(replay);
    assert.equal((await h.park()).outcomes[0]?.state, "parked-write");
    const intent = parkedIntent(h.database);
    const attempts = h.database.authority.writeAttempts.listByIntent(intent.writeIntentId);
    if (replay === "checkpoint") substituteCheckpoint(h.database);
    else source.eid = OTHER_EID;
    request("resolve-write-absent");
    h.world.probeResults.push(absentProbeEvidence(h.clock.now().toISOString()));

    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");

    assert.deepEqual(h.world.events.filter(event => !event.startsWith("read:")), []);
    assert.equal(h.world.probeResults.length, 1);
    const after = parkedIntent(h.database);
    assert.ok(after.status === "parked" && after.recheck === undefined);
    assert.equal(after.parkedCode, "unknown");
    assert.equal(after.message, "Relay cannot confirm the earlier results of this run, so nothing was saved again. Finish this record in the target system, then choose Mark as failed.");
    assert.equal(after.generation, intent.generation);
    assert.deepEqual(h.database.authority.writeAttempts.listByIntent(intent.writeIntentId), attempts);
  });

  it.each(["checkpoint", "always-rerun"] as const)("permits the Not saved retry when a %s prerequisite is unchanged", async replay => {
    const { h, request } = await prerequisiteWorld(replay);
    assert.equal((await h.park()).outcomes[0]?.state, "parked-write");
    const { writeIntentId } = parkedIntent(h.database);
    request("resolve-write-absent");
    delete h.world.commitThrows;
    h.world.commitOutput = receipt;
    h.world.probeResults.push(absentProbeEvidence(h.clock.now().toISOString()));

    assert.equal((await h.resume()).outcomes[0]?.state, "done");

    const settled = parkedIntent(h.database);
    assert.ok(settled.status === "committed");
    assert.equal(settled.generation, 2);
    assert.equal(h.database.authority.writeAttempts.listByIntent(writeIntentId).length, 2);
    assert.equal(h.world.events.filter(event => event.startsWith("commit-click:")).length, 1);
  });

  it("rechecks with the original prerequisite when a backdated one was recorded between the fence and the park", async () => {
    const { h, request } = await prerequisiteWorld("checkpoint");
    const lose = hook("the backdated earlier result", () => {
      h.clock.advanceWall(1);
      substituteCheckpoint(h.database);
    }, "Save response lost");
    h.world.afterCommitClickBeforeTaskSettlement = async () => { lose(); };
    assert.equal((await h.park(false)).outcomes[0]?.state, "parked-write");
    request("recheck-write");
    h.world.probeResults.push(unknownProbeVerdict(h.clock.now().toISOString()));
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    request("recheck-write");
    h.world.probeResults.push({ state: "present", proof: receipt });

    const resumed = (await h.resume()).outcomes[0];
    const settled = parkedIntent(h.database);
    assert.equal(resumed?.state, "done", settled.status === "parked" ? settled.message : "Expected the run to finish.");

    assert.deepEqual(h.world.events, ["probe"]);
    assert.equal(settled.status, "committed");
  });

  it.each(["attempting", "parked"] as const)("reads the recorded history once for every prerequisite of an %s write", async status => {
    const { h, descriptor } = await prerequisiteWorld("checkpoint");
    await h.park();
    const { authority } = h.database;
    const run = authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(run);
    const intent = status === "parked" ? parkedIntent(h.database)
      : WriteIntentRecordSchema.parse(attemptingIntentFixture(WRITE_FIXTURE_RUN_ID).intent);
    let pages = 0;
    const timelineEvents = { page: (request: Parameters<typeof authority.timelineEvents.page>[0]) => {
      pages += 1;
      return authority.timelineEvents.page(request);
    } };
    const { runCheckpoints, gateResults, runs, runStateFacts } = authority;
    assert.deepEqual(rebuildCommitInput({ runCheckpoints, gateResults, runs, runStateFacts, timelineEvents }, descriptor,
      writeFixtureTransactionNode(descriptor), { run, intent, originalAttempt: true }), { eid: WRITE_FIXTURE_EID });
    assert.equal(pages, 1);
  });
});

it.each(["cold", "held"] as const)("restores Saved after a retry replays the manual prerequisite with %s recovery", async recovery => {
  const { h, request, runId, descriptor } = await parkedRetry(true);
  const parked = h.database.authority.runs.get(runId);
  assert.ok(parked?.lifecycle.state === "parked-write");
  request("recheck-write", runId);
  await pauseAtPrerequisite(h.kernel, h.clock, ["eligible"], () => h.resume());
  const { database } = h.restart();
  requireTaskProof({ database, clock: h.clock }, descriptor, parked, "eligible");
  recoverInterruptedCheck({ ...h, database }, parked, descriptor, recovery);
  assert.deepEqual(h.world.events, []);
});

it.each(["cold", "held"] as const)("restores Not saved after one fresh prerequisite read with %s recovery", async recovery => {
  const { h, request, descriptor } = await prerequisiteWorld("always-rerun");
  assert.equal((await h.park()).outcomes[0]?.state, "parked-write");
  const parked = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(parked?.lifecycle.state === "parked-write");
  request("resolve-write-absent");
  await pauseAtPrerequisite(h.kernel, h.clock, ["eligible", "eligible"], () => h.resume());
  const { database } = h.restart();
  requireTaskProof({ database, clock: h.clock }, descriptor, parked, "eligible");
  const beforeRestore = refuseDamagedHistory({ database, clock: h.clock }, descriptor, WRITE_FIXTURE_RUN_ID, [contradictoryRead(WRITE_FIXTURE_RUN_ID)]);
  recoverInterruptedCheck({ ...h, database, beforeRestore }, parked, descriptor, recovery);
  assert.deepEqual(h.world.events, ["read:absent"]);
});

it.each(["cold", "held"] as const)("keeps a skipped Not saved read distinct from a later Saved answer with %s recovery", async recovery => {
  const { descriptor, commit } = conditionalReadFixture();
  const h = await roundTrip(descriptor, undefined, descriptor, commit);
  assert.equal((await h.park()).outcomes[0]?.state, "parked-write");
  const { runs, writeAttempts, runStateFacts, commandAudits } = h.database.authority;
  const parked = runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(parked?.lifecycle.state === "parked-write");
  const { writeIntentId, intentGeneration } = parked.lifecycle;
  const attempts = writeAttempts.listByIntent(writeIntentId);
  const answer = (type: "resolve-write-absent" | "recheck-write") => {
    const run = runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(run?.lifecycle.state === "parked-write");
    const request = resolutionCommand(type, { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: run.version, writeIntentId, intentGeneration }, {});
    assert.equal(h.kernel.execute(request).state, "applied");
    return request.commandId;
  };
  const first = answer("resolve-write-absent");
  const audit = commandAudits.findByCommand(first);
  assert.equal(audit?.result.state, "applied");
  h.world.events.length = 0;
  await pauseAtPrerequisite(h.kernel, h.clock, ["optional-read"], () => h.resume());
  const paused = runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(paused?.pause?.state === "paused");
  const execution = `${paused.envelope.traceId}/optional-read#${paused.claimGeneration}.1`;
  const finish = runStateFacts.list(WRITE_FIXTURE_RUN_ID).find(({ fact }) => fact.kind === "step-finished" && fact.execution === execution)?.fact;
  assert.ok(finish?.kind === "step-finished" && finish.outcome === "skipped" && finish.notRunReason === "condition-false");
  recoverInterruptedCheck(h, parked, descriptor, recovery);
  const second = answer("recheck-write");
  assert.notEqual(first, second);
  assert.deepEqual(commandAudits.findByCommand(first), audit);
  assert.equal(commandAudits.findByCommand(second)?.result.state, "applied");
  const queued = runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(queued?.lifecycle.state === "queued");
  const service = testRunService(h.database, h.clock, descriptor);
  assert.equal(coldPreflightRecheckPort(service).restoreColdPreflightRechecks([queued], descriptor.id), true);
  assert.deepEqual(runs.get(WRITE_FIXTURE_RUN_ID)?.lifecycle, parked.lifecycle);
  assert.deepEqual(writeAttempts.listByIntent(writeIntentId), attempts);
  assert.deepEqual(h.world.events, []);
});

it.each([
  { withdraw: false, recovery: "cold" }, { withdraw: false, recovery: "held" },
  { withdraw: true, recovery: "cold" }, { withdraw: true, recovery: "held" },
] as const)("restores an interrupted Not saved read with $recovery recovery and withdrawal $withdraw", async ({ withdraw, recovery }) => {
  const { h, request, descriptor } = await prerequisiteWorld("always-rerun");
  const runId = WRITE_FIXTURE_RUN_ID;
  assert.equal((await h.park()).outcomes[0]?.state, "parked-write");
  const parked = h.database.authority.runs.get(runId);
  assert.ok(parked?.lifecycle.state === "parked-write");
  request("resolve-write-absent");
  h.world.onRead = hook("Pause inside the fresh read", () => {
    const pending = operatorEdit(h, "pause");
    assert.ok(pending.lifecycle.state === "running" && pending.lifecycle.currentNodeId === "eligible");
    const polls = h.scheduler.pending().filter(entry => entry.deadlineMonotonicMs <= h.clock.monotonicMs() + WORK_CONTROL_POLL_MS);
    assert.ok(polls.length);
    for (const poll of polls) poll.fire();
    if (withdraw) operatorEdit(h, "resume");
  });
  const outcome = await h.resume(undefined, async () => {
    const run = h.database.authority.runs.get(runId);
    if (withdraw && run?.lifecycle.state === "queued" && !run.pause) {
      testRunService(h.database, h.clock, descriptor).pause({ commandId: randomUUID(), runId, expectedVersion: run.version, origin: "shutdown" });
    }
  });
  assert.deepEqual(outcome.outcomes, [{ state: "abandoned", runId, reason: withdraw ? "resumed" : "paused" }]);
  const { database } = h.restart();
  const { runs, runStateFacts, runCheckpoints } = database.authority;
  const paused = runs.get(runId);
  assert.ok(paused?.pause?.state === "paused");
  const { workflow, itemId, traceId, attempt } = paused.envelope;
  const execution = `${traceId}/eligible#${paused.claimGeneration}.1`;
  const facts = runStateFacts.list(runId);
  const pair = facts.filter(({ fact }) => "execution" in fact && fact.execution === execution);
  assert.deepEqual(pair.map(({ fact }) => fact.kind), ["step-started", "step-finished"]);
  const end = pair[1];
  assert.ok(end?.fact.kind === "step-finished" && end.fact.outcome === "cancelled");
  const records = runCheckpoints.listByAttempt(workflow, itemId, "eligible", attempt);
  const original = records[0];
  assert.ok(original && records.length === 1 && original.claimGeneration < paused.claimGeneration);
  const control = (rows: typeof facts) => queuedCheckControl({ ...database.authority, runStateFacts: { ...runStateFacts, list: () => rows } }, paused, descriptor);
  assert.equal(control(facts), "resume");
  assert.equal(control(facts.filter(row => row !== end)), "held");
  assert.equal(control([...facts, { ...end, cursor: PositiveIntSchema.parse(end.cursor + 1), fact: { ...end.fact, execution: `${traceId}/later#${paused.claimGeneration}.1` } }]), "held");
  const failed = { ...end, fact: { ...end.fact, outcome: "failed" as const, notRunReason: null } };
  rejectCheckDamage({ database, clock: h.clock }, descriptor, runId, { runStateFacts: { ...runStateFacts,
    list: () => facts.map(row => row === end ? failed : row) } });
  const generation = PositiveIntSchema.parse(paused.claimGeneration);
  const stray = { ...original, claimGeneration: generation };
  const { timelineEvents } = database.authority;
  const replay = timelineEvents.page({ runId, limit: 1000 }).find(({ payload }) => payload.kind === "checkpoint-replayed" && payload.claimGeneration === generation);
  assert.ok(replay?.payload.kind === "checkpoint-replayed" && replay.payload.checkpoint.nodeId === "confirmed");
  const extra = { ...replay, payload: { ...replay.payload, checkpoint: timelineCheckpointReference(original) } };
  assert.equal(queuedCheckControl({ ...database.authority, timelineEvents: { ...timelineEvents,
    page: input => [...timelineEvents.page(input), extra] } }, paused, descriptor), "held");
  assert.equal(queuedCheckControl({ ...database.authority, runCheckpoints: { ...runCheckpoints,
    get: key => key.nodeId === "eligible" ? undefined : runCheckpoints.get(key) } }, paused, descriptor), "held");
  assert.equal(queuedCheckControl({ ...database.authority, runCheckpoints: { ...runCheckpoints,
    listByAttempt: (...args) => [...runCheckpoints.listByAttempt(...args), stray] } }, paused, descriptor), "held");
  recoverInterruptedCheck({ ...h, database }, parked, descriptor, recovery);
  assert.deepEqual(h.world.events, ["read:absent"]);
});

it("restores a retry paused before resubmission with the earlier run's replayed prerequisites", async () => {
  const { h, request, runId, descriptor } = await parkedRetry(false);
  const parked = h.database.authority.runs.get(runId);
  assert.ok(parked?.lifecycle.state === "parked-write");
  request("resolve-write-absent", runId);
  h.world.probeResults.push(absentProbeEvidence(h.clock.now().toISOString()));
  h.world.onPrepare = hook("Pause after replay on the retry", () => {
    const run = h.database.authority.runs.get(runId);
    assert.ok(run?.lifecycle.state === "running");
    assert.equal(h.kernel.execute({ commandId: randomUUID(), family: "run", type: "pause", source: "dashboard",
      requestedBy: "local-operator", requestedAt: h.clock.now().toISOString(), target: { runId, expectedVersion: run.version } }).state, "applied");
  });
  assert.deepEqual((await h.resume()).outcomes[0], { state: "abandoned", runId, reason: "paused" });
  const { database } = h.restart();
  recoverInterruptedCheck({ ...h, database }, parked, descriptor, "cold");
  assert.deepEqual(h.world.events.filter(event => event.startsWith("commit-click:")), []);
});

it.each(["cold", "held"] as const)("replays the fresh predecessor after Resume and restores through %s", recovery => freshPredecessor(recovery, false));
it.each(["cold", "held"] as const)("restores Not saved after an unknown probe parks the same attempt through %s", recovery => freshPredecessor(recovery, true));

async function freshPredecessor(recovery: "cold" | "held", repark: boolean) {
  const binding = interruptedBinding();
  const { h, request, descriptor } = await prerequisiteWorld("always-rerun", binding);
  const runId = WRITE_FIXTURE_RUN_ID;
  assert.equal((await h.park()).outcomes[0]?.state, "parked-write");
  const parked = h.database.authority.runs.get(runId);
  assert.ok(parked?.lifecycle.state === "parked-write");
  request("resolve-write-absent");
  await pauseAtPrerequisite(h.kernel, h.clock, ["eligible", "eligible"], () => h.resume());
  const first = h.database.authority.runs.get(runId);
  assert.ok(first?.pause?.state === "paused");
  const resumed = resumeCheck(h.database, h.clock, first, descriptor);
  const selected = resumed.envelope.continuation?.checkpoints.find(row => row.nodeId === "eligible");
  assert.ok(selected && selected.claimGeneration === Number(first.claimGeneration));
  const pending = parkedIntent(h.database);
  assert.ok(pending.status === "parked" && pending.recheck);
  if (repark) {
    h.world.probeResults.push(unknownProbeVerdict(h.clock.now().toISOString()));
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    assert.deepEqual(h.world.events, ["read:absent", "probe"]);
    const next = parkedIntent(h.database);
    assert.ok(next.status === "parked" && !next.recheck && next.currentAttemptId === pending.currentAttemptId);
  }
  const latest = repark ? h.database.authority.runs.get(runId) : parked;
  assert.ok(latest?.lifecycle.state === "parked-write");
  if (repark) request("resolve-write-absent");
  binding.arm();
  await pauseAtPrerequisite(h.kernel, h.clock, ["submit-write"], () => h.resume());
  const { database } = h.restart();
  const { runs, timelineEvents, runCheckpoints } = database.authority;
  const paused = runs.get(runId);
  assert.ok(paused?.pause?.state === "paused");
  const replay = timelineEvents.page({ runId, limit: 1000 }).find(({ payload }) => payload.kind === "checkpoint-replayed"
    && payload.claimGeneration === Number(paused.claimGeneration) && payload.checkpoint.nodeId === "eligible")?.payload;
  assert.ok(replay?.kind === "checkpoint-replayed" && replay.checkpoint.claimGeneration === selected.claimGeneration);
  for (const generation of [parked.claimGeneration, first.claimGeneration]) {
    const damaged = { ...runCheckpoints, get: (key: Parameters<typeof runCheckpoints.get>[0]) =>
      key.nodeId === "eligible" && key.claimGeneration === Number(generation) ? undefined : runCheckpoints.get(key) };
    rejectCheckDamage({ database, clock: h.clock }, descriptor, runId, { runCheckpoints: damaged });
  }
  const beforeRestore = repark ? refuseDamagedHistory({ database, clock: h.clock }, descriptor, runId,
    earlierAnswerDamage(pending.recheck.commandId, latest.claimGeneration)) : undefined;
  h.clock.advanceWall(30_001);
  recoverInterruptedCheck({ ...h, database, beforeRestore }, latest, descriptor, recovery);
  assert.deepEqual(h.world.events, repark ? [] : ["read:absent"]);
}

async function singleReadCheck(retry: boolean) {
  const { descriptor, commit } = singleReadWriteFixture(retry);
  const h = await roundTrip(descriptor, undefined, descriptor, commit);
  assert.equal((await h.park()).outcomes[0]?.state, "parked-write");
  const runId = WRITE_FIXTURE_RUN_ID;
  const parked = h.database.authority.runs.get(runId);
  assert.ok(parked?.lifecycle.state === "parked-write");
  const { writeIntentId, intentGeneration } = parked.lifecycle;
  assert.equal(h.kernel.execute(resolutionCommand("resolve-write-absent", { runId, expectedVersion: parked.version, writeIntentId, intentGeneration }, {})).state, "applied");
  h.world.events.length = 0;
  return { h, descriptor, parked, runId };
}

function pollPause(h: Awaited<ReturnType<typeof roundTrip>>) {
  operatorEdit(h, "pause");
  const polls = h.scheduler.pending().filter(entry => entry.deadlineMonotonicMs === h.clock.monotonicMs() + WORK_CONTROL_POLL_MS);
  assert.ok(polls.length);
  for (const poll of polls) poll.fire();
}

it.each([[true, "cold"], [false, "cold"], [true, "held"], [false, "held"]] as const)(
  "preserves the earlier Resume after another expiry with cancellation %s through %s", async (cancel, recovery) => {
    const { h, descriptor, parked, runId } = await singleReadCheck(false);
    await pauseAtPrerequisite(h.kernel, h.clock, [], () => h.resume());
    const first = h.database.authority.runs.get(runId);
    assert.ok(first?.pause?.state === "paused");
    const resumed = resumeCheck(h.database, h.clock, first, descriptor);
    const original = resumed.envelope.continuation?.checkpoints[0];
    assert.ok(original && original.claimGeneration === Number(parked.claimGeneration));
    h.clock.advanceWall(30_001);
    h.world.onRead = hook("Pause in continued read", () => {
      if (cancel) pollPause(h);
      else operatorEdit(h, "pause");
    });
    assert.deepEqual((await h.resume()).outcomes, [{ state: "abandoned", reason: "paused", runId }]);
    const { database } = h.restart();
    const paused = database.authority.runs.get(runId);
    assert.ok(paused?.pause?.state === "paused");
    assert.deepEqual(paused.envelope.continuation?.checkpoints, [original]);
    const last = database.authority.runStateFacts.list(runId).at(-1)?.fact;
    assert.ok(last?.kind === "step-finished" && last.outcome === (cancel ? "cancelled" : "done"));
    recoverInterruptedCheck({ ...h, database }, parked, descriptor, recovery);
    assert.deepEqual(h.world.events, ["read:absent"]);
  });

it.each([
  ["done", "held"], ["cancelled", "held"], ["backoff", "held"], ["done", "cold"], ["cancelled", "cold"], ["backoff", "cold"],
] as const)("restores a transient read retry paused at %s through %s", async (stop, recovery) => {
  const { h, descriptor, parked, runId } = await singleReadCheck(true);
  const reads = h.stores.stores.flatMap(store => Object.values(store.tasks)).filter(task => task.impl.retry);
  assert.equal(reads.length, 1);
  const policies = vi.spyOn(passive, "retryingReadPolicies").mockReturnValue(reads.map(task => {
    assert.ok(task.impl.retry);
    return { contract: task.contract, retry: task.impl.retry };
  }));
  try {
    await interruptedRetry({ h, descriptor, parked, runId }, stop, recovery);
  } finally { policies.mockRestore(); }
});

it("matches every installed read retry policy before a worker loads its stores", () => {
  const reads = taskStoreRegistry.stores.flatMap(store => Object.values(store.tasks)).filter(task => task.impl.retry);
  assert.equal(installed.retryingReads().length, reads.length);
  for (const task of reads) assert.ok(installed.retryingReads().includes(task));
  assert.deepEqual(passive.retryingReadPolicies().map(({ contract, retry }) => [contract, retry]),
    installed.retryingReads().map(task => [task.contract, task.impl.retry]));
});

async function interruptedRetry({ h, descriptor, parked, runId }: Awaited<ReturnType<typeof singleReadCheck>>,
  stop: "done" | "backoff" | "cancelled", recovery: "cold" | "held") {
  const schedule = h.scheduler.schedule.bind(h.scheduler);
  const spy = vi.spyOn(h.scheduler, "schedule").mockImplementation((deadline, fire) => {
    const handle = schedule(deadline, fire);
    if (deadline === h.clock.monotonicMs() + 17) queueMicrotask(() => {
      if (stop === "backoff") pollPause(h);
      else fire();
    });
    return handle;
  });
  if (stop !== "backoff") h.world.onRead = hook("Pause in second attempt", () => {
    if (stop === "cancelled") pollPause(h);
    else operatorEdit(h, "pause");
  });
  try {
    assert.deepEqual((await h.resume()).outcomes, [{ state: "abandoned", runId, reason: "paused" }]);
  } finally { spy.mockRestore(); }
  const { database } = h.restart();
  const { runs, runStateFacts } = database.authority;
  const paused = runs.get(runId);
  assert.ok(paused?.pause?.state === "paused");
  const rows = runStateFacts.list(runId);
  const prefix = `${paused.envelope.traceId}/eligible#${paused.claimGeneration}.`;
  const ends = rows.flatMap(({ fact }) => fact.kind === "step-finished" && fact.execution.startsWith(prefix) ? [[fact.execution, fact.outcome]] : []);
  assert.deepEqual(ends, stop === "backoff" ? [[prefix + "1", "failed"]] : [[prefix + "1", "failed"], [prefix + "2", stop]]);
  if (stop === "cancelled") {
    const exhausted = rows.map(row => row.fact.kind === "step-finished" && row.fact.execution === prefix + "2"
      ? { ...row, fact: { ...row.fact, outcome: "failed" as const, notRunReason: null } } : row);
    rejectCheckDamage({ database, clock: h.clock }, descriptor, runId, { runStateFacts: { ...runStateFacts, list: () => exhausted } });
  }
  const damaged = rows.filter(({ fact }) => fact.kind !== "step-finished" || fact.execution !== prefix + "1");
  rejectCheckDamage({ database, clock: h.clock }, descriptor, runId, { runStateFacts: { ...runStateFacts, list: () => damaged } });
  const wrong = rows.map(row => "execution" in row.fact && row.fact.execution === prefix + "1"
    ? { ...row, fact: { ...row.fact, execution: prefix + "3" } } : row);
  rejectCheckDamage({ database, clock: h.clock }, descriptor, runId, { runStateFacts: { ...runStateFacts, list: () => wrong } });
  recoverInterruptedCheck({ ...h, database }, parked, descriptor, recovery);
  assert.deepEqual(h.world.events, stop === "backoff" ? [] : ["read:absent"]);
}

it.each([
  ["ordinary", "cold"], ["ordinary", "held"], ["ordinary", "damaged"], ["renewed", "cold"], ["renewed", "held"], ["renewed", "damaged"],
] as const)(
  "checks Not saved after the %s Pause with %s recovery evidence", async (history, recovery) => {
    const binding = interruptedBinding();
    const { h, request, descriptor } = await prerequisiteWorld("always-rerun", binding);
    const runId = WRITE_FIXTURE_RUN_ID;
    const { runs } = h.database.authority;
    if (history === "ordinary") {
      await pauseAtPrerequisite(h.kernel, h.clock, [], () => h.park());
      const paused = runs.get(runId);
      assert.ok(paused?.pause?.state === "paused");
      assert.deepEqual(resumeCheck(h.database, h.clock, paused, descriptor).envelope.continuation?.checkpoints, []);
      assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    } else assert.equal((await h.park()).outcomes[0]?.state, "parked-write");
    const parked = runs.get(runId);
    assert.ok(parked?.lifecycle.state === "parked-write");
    if (history === "renewed") {
      request("resolve-write-absent");
      await pauseAtPrerequisite(h.kernel, h.clock, ["eligible", "eligible"], () => h.resume());
      recoverInterruptedCheck(h, parked, descriptor, "cold");
      assert.deepEqual(h.world.events, ["read:absent"]);
    }
    request("resolve-write-absent");
    binding.arm();
    await pauseAtPrerequisite(h.kernel, h.clock, ["submit-write"], () => h.resume());
    const { database } = h.restart();
    const { runCheckpoints, timelineEvents } = database.authority;
    const paused = database.authority.runs.get(runId);
    assert.ok(paused?.pause?.state === "paused");
    const replay = timelineEvents.page({ runId, limit: 1000 }).find(({ payload }) => payload.kind === "checkpoint-replayed"
      && payload.claimGeneration === Number(paused.claimGeneration) && payload.checkpoint.nodeId === "eligible")?.payload;
    assert.ok(replay?.kind === "checkpoint-replayed");
    assert.equal(replay.checkpoint.claimGeneration, Number(paused.claimGeneration) - 1);
    for (const generation of new Set([Number(parked.claimGeneration), replay.checkpoint.claimGeneration])) {
      rejectCheckDamage({ database, clock: h.clock }, descriptor, runId, { runCheckpoints: { ...runCheckpoints,
        get: key => key.nodeId === "eligible" && key.claimGeneration === generation ? undefined : runCheckpoints.get(key) } });
    }
    const selected = runCheckpoints.get(replay.checkpoint);
    assert.ok(selected);
    rejectChangedRead({ database, clock: h.clock }, descriptor, { ...selected, output: { ...selected.output, value: { eid: OTHER_EID } } });
    if (recovery === "damaged") requireReplayProof({ database, clock: h.clock }, descriptor, runId, "eligible");
    else recoverInterruptedCheck({ ...h, database }, parked, descriptor, recovery);
    assert.deepEqual(h.world.events, []);
  });

it("refuses damaged fresh observations before Resume can capture a new digest", async () => {
  const { h, request, descriptor } = await prerequisiteWorld("always-rerun");
  assert.equal((await h.park()).outcomes[0]?.state, "parked-write");
  const runId = WRITE_FIXTURE_RUN_ID;
  request("resolve-write-absent");
  await pauseAtPrerequisite(h.kernel, h.clock, ["eligible", "eligible"], () => h.resume());
  const { database } = h.restart();
  const { runs, runCheckpoints } = database.authority;
  const paused = runs.get(runId);
  assert.ok(paused?.pause?.state === "paused");
  const { workflow, itemId, attempt } = paused.envelope;
  const current = runCheckpoints.listByAttempt(workflow, itemId, "eligible", attempt).at(-1);
  assert.ok(current && current.claimGeneration === Number(paused.claimGeneration));
  const fact = current.provenance[0], leaf = current.observationOrigins?.[0];
  assert.ok(fact && leaf);
  assert.equal(queuedCheckControl(database.authority, paused, descriptor), "resume");
  const earlier = "2000-01-01T00:00:00.000Z";
  for (const change of [
    { provenance: [] }, { provenance: [{ ...fact, source: "operator" }] },
    { provenance: [{ ...fact, observedAt: earlier, originalObservedAt: earlier }] },
    { provenance: [{ ...fact, originalObservedAt: earlier }] },
    { observationOrigins: [{ ...leaf, origin: { ...leaf.origin, field: "missing" } }] },
    { observationOrigins: [{ ...leaf, origin: { ...leaf.origin, path: [0] } }] },
  ]) {
    const changed = RunCheckpointRecordSchema.parse({ ...current, ...change });
    rejectChangedRead({ database, clock: h.clock }, descriptor, changed);
  }
  assert.deepEqual(h.world.events, ["read:absent"]);
});

it.each([true, false])("checks a dependency origin against the exact eligible value with alias %s", async alias => {
  const { descriptor, commit } = aliasReadWriteFixture(alias);
  const h = await roundTrip(descriptor, undefined, descriptor, commit);
  const runId = WRITE_FIXTURE_RUN_ID;
  assert.equal((await h.park()).outcomes[0]?.state, "parked-write");
  const parked = h.database.authority.runs.get(runId);
  assert.ok(parked?.lifecycle.state === "parked-write");
  const { writeIntentId, intentGeneration } = parked.lifecycle;
  assert.equal(h.kernel.execute(resolutionCommand("resolve-write-absent", { runId, expectedVersion: parked.version, writeIntentId, intentGeneration }, {})).state, "applied");
  h.world.events.length = 0;
  await pauseAtPrerequisite(h.kernel, h.clock, ["eligible", "eligible"], () => h.resume());
  const { database } = h.restart();
  const { workflow, itemId, attempt } = parked.envelope;
  const rows = database.authority.runCheckpoints.listByRunAttempt(workflow, itemId, runId, attempt);
  const source = rows.find(row => row.nodeId === "confirmed");
  const origin = source?.observationOrigins?.[0]?.origin;
  const fresh = rows.find(row => row.nodeId === "eligible" && row.claimGeneration > parked.claimGeneration);
  assert.ok(source && origin && fresh);
  if (alias) assert.deepEqual(fresh.observationOrigins?.[0]?.origin, origin);
  else rejectChangedRead({ database, clock: h.clock }, descriptor, { ...fresh, observationOrigins: [{ path: ["eid"], origin }] });
  const damage = alias ? [changedRead({ ...source, provenance: [] })] : [];
  const beforeRestore = refuseDamagedHistory({ database, clock: h.clock }, descriptor, runId, damage);
  recoverInterruptedCheck({ ...h, database, beforeRestore }, parked, descriptor, "cold");
  assert.deepEqual(h.world.events, [alias ? "read:alias" : "read:absent"]);
});
