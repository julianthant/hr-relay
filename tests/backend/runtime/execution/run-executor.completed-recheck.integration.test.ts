import { pauseAtPrerequisite, recoverInterruptedCheck } from "../../../support/helpers/backend/held-check-interrupts.js";
import { interruptedBinding, requireApprovalProof } from "../../../support/helpers/backend/held-check-replays.js";
import { createGateSourceRuntime, type GateSourcePort } from "../../../../src/backend/runtime/gates/gate-source-runtime.js";
import { GateIdSchema, PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { lifecycleCommandId, RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { recordHistoricalRecover } from "../../../support/helpers/backend/record-historical-recover.js";
import * as continuation from "../../../../src/backend/storage/sqlite/run-continuation.js";
import { deriveGateResultCheckpointFingerprint, OperatorGateResultRecordSchema, SourceGateResultRecordSchema } from "../../../../src/models/workflow/gates.js";
import { randomUUID } from "node:crypto";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { descriptorRuntimeNodes } from "../../../../src/workflow-kit/workflow.js";
import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";
import { deriveIdempotencyKeyDigest } from "../../../../src/rules/write-safety/write-safety.js";
import { absentProbeEvidence, WRITE_FIXTURE_EID, WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { approvedWriteDescriptor, phasedWriteFixture } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
const { cleanup, roundTrip, resolutionCommand } = createParkedWriteRoundTripTestWorld();
afterEach(cleanup);
function submissionAbsence() {
  const absent = absentProbeEvidence(WRITE_FIXTURE_NOW);
  return { ...absent, evidence: { ...absent.evidence,
    idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", `${WRITE_FIXTURE_EID}|fixture-submit`) } };
}
async function parkedPhase(draftEid?: () => string, submitEid?: () => string) {
  const { descriptor, commit } = phasedWriteFixture(false, draftEid, submitEid);
  const harness = await roundTrip(descriptor, undefined, descriptor, commit);
  const { database, world, kernel } = harness, runId = WRITE_FIXTURE_RUN_ID;
  const absent = absentProbeEvidence(WRITE_FIXTURE_NOW), submitAbsent = submissionAbsence();
  world.probeResults.push(absent, submitAbsent);
  world.verifyResults.push({ state: "present", proof: world.commitOutput });
  world.afterCommitClickBeforeTaskSettlement = async () => {
    if (world.events.filter(event => event.startsWith("commit-click:")).length === 2) throw new Error("lost submission receipt");
  };
  harness.enqueue();
  await harness.resume();
  const run = database.authority.runs.get(runId);
  assert.ok(run?.lifecycle.state === "parked-write", JSON.stringify([run?.lifecycle, world.events]));
  const intent = database.authority.writeIntents.get(run.lifecycle.writeIntentId);
  assert.ok(intent?.status === "parked" && intent.taskId === commit.id);
  return { harness, runId, run, intent, kernel, world, absent, submitAbsent };
}
it.each(["present", "absent", "foreign", "unknown"] as const)("rechecks a later phase after restart with %s evidence and no repeated draft", async verdict => {
  const { harness, runId, run, intent, kernel, world, absent, submitAbsent } = await parkedPhase();
  const target = { runId, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation };
  assert.equal(kernel.execute(resolutionCommand("recheck-write", target, {})).state, "applied");
  assert.equal(kernel.execute(resolutionCommand("recheck-write", target, {})).state, "conflict");
  const restarted = harness.restart();
  world.probeResults.push({
    present: { state: "present", proof: { transactionId: "T998877" } }, absent: submitAbsent, foreign: absent,
    unknown: { state: "unknown", reason: "offline", observedAt: WRITE_FIXTURE_NOW },
  }[verdict]);
  const offset = world.events.length;
  await restarted.resume();
  const resumed = restarted.database.authority.runs.get(runId);
  const settled = restarted.database.authority.writeIntents.get(intent.writeIntentId);
  assert.deepEqual(world.events.slice(offset).filter(event => /probe|commit-click|prepare|verify/u.test(event)), ["probe"]);
  if (verdict !== "present") {
    assert.ok(resumed?.lifecycle.state === "parked-write" && settled?.status === "parked" && settled.recheck === undefined);
    if (verdict === "absent") assert.equal(settled.authorityReason.code, "inline-recovery-absent");
    assert.equal(settled.currentAttemptId, intent.currentAttemptId);
    assert.equal(settled.generation, intent.generation);
    return;
  }
  assert.ok(resumed?.lifecycle.state === "terminal" && resumed.lifecycle.outcome === "done", JSON.stringify(resumed?.lifecycle));
  assert.ok(settled?.status === "committed" && settled.currentAttemptId === intent.currentAttemptId && settled.generation === intent.generation);
});
it("returns an unproved draft to the original hold and accepts a new check after evidence is restored", async () => {
  let eid = WRITE_FIXTURE_EID;
  const { harness, runId, run, intent, kernel, world } = await parkedPhase(() => eid);
  const request = (expectedVersion: number) => resolutionCommand("recheck-write", {
    runId, expectedVersion, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
  const stale = request(run.version);
  assert.equal(kernel.execute(request(run.version)).state, "applied");
  eid = "10899999";
  const before = [...world.events];
  await harness.resume();
  const held = harness.database.authority.runs.get(runId);
  assert.ok(held?.lifecycle.state === "parked-write", JSON.stringify(held?.lifecycle));
  const original = harness.database.authority.writeIntents.get(intent.writeIntentId);
  assert.ok(original?.status === "parked" && original.recheck === undefined && original.currentAttemptId === intent.currentAttemptId);
  assert.deepEqual(world.events, before);
  assert.equal(kernel.execute(stale).state, "conflict");
  const foreign = request(held.version);
  assert.equal(kernel.execute({ ...foreign, target: { ...foreign.target, writeAttemptId: randomUUID() } }).state, "rejected");
  assert.deepEqual(harness.database.authority.writeIntents.get(intent.writeIntentId), original);
  eid = WRITE_FIXTURE_EID;
  assert.equal(kernel.execute(request(held.version)).state, "applied");
  world.probeResults.push({ state: "present", proof: { transactionId: "T998877" } });
  await harness.resume();
  assert.equal(harness.database.authority.writeIntents.get(intent.writeIntentId)?.status, "committed");
  assert.deepEqual(world.events.slice(before.length).filter(event => /probe|commit-click|prepare|verify/u.test(event)), ["probe"]);
});
async function confirmedDraft(review: true | "bound" | "unrelated" | "checkpoint", approved: boolean, refuseFirst = false) {
  const eligibility = { eid: String(WRITE_FIXTURE_EID) }, runId = WRITE_FIXTURE_RUN_ID;
  let invalid = false;
  const { descriptor, commit } = phasedWriteFixture(review, () => invalid ? "invalid" : WRITE_FIXTURE_EID, () => eligibility.eid);
  const h = await roundTrip(descriptor, undefined, descriptor, commit);
  const { database, world, kernel } = h;
  world.afterCommitClickBeforeTaskSettlement = async () => { throw new Error("lost draft"); };
  await h.park(false);
  const run = database.authority.runs.get(runId);
  assert.ok(run?.lifecycle.state === "parked-write", JSON.stringify(run?.lifecycle));
  assert.equal(kernel.execute(resolutionCommand("recheck-write", { runId, expectedVersion: run.version,
    writeIntentId: run.lifecycle.writeIntentId, intentGeneration: run.lifecycle.intentGeneration }, {})).state, "applied");
  if (refuseFirst) {
    invalid = true;
    const before = [...world.events];
    await h.resume();
    const held = database.authority.runs.get(runId);
    assert.ok(held?.lifecycle.state === "parked-write", JSON.stringify(held?.lifecycle));
    assert.equal(held.lifecycle.writeIntentId, run.lifecycle.writeIntentId);
    assert.deepEqual(world.events, before);
    invalid = false;
    assert.equal(kernel.execute(resolutionCommand("recheck-write", { runId, expectedVersion: held.version,
      writeIntentId: run.lifecycle.writeIntentId, intentGeneration: run.lifecycle.intentGeneration }, {})).state, "applied");
  }
  delete world.afterCommitClickBeforeTaskSettlement;
  world.probeResults.push({ state: "present", proof: { transactionId: "T998877" } });
  await h.resume();
  const gate = database.authority.runs.get(runId);
  assert.ok(gate?.lifecycle.state === "parked-gate", JSON.stringify(gate?.lifecycle));
  const node = descriptorRuntimeNodes(descriptor).find(candidate => candidate.id === "approval");
  assert.ok(node?.kind === "gate");
  const answer = (gateId: string) => kernel.execute({ commandId: randomUUID(), family: "gate", type: "resolve-gate",
    source: "dashboard", requestedBy: "local-operator", requestedAt: WRITE_FIXTURE_NOW, target: { runId, expectedVersion: gate.version, gateId },
    payload: { result: { schemaHash: deriveSchemaHash(node.result, "output"), value: { approved } } } });
  assert.equal(answer("other").state, "rejected");
  assert.equal(world.events.filter(e => e.startsWith("commit-click:")).length, 1);
  assert.equal(answer("approval").state, "applied");
  return { h, database, world, runId, eligibility };
}
it.each(["approved", "changed", "declined"])("authenticates the draft before refreshing its subject on %s resume", async decision => {
  const { h, world, runId, eligibility } = await confirmedDraft("bound", decision !== "declined");
  const { database, resume } = h.restart(), [draft] = database.authority.writeIntents.listByRun(runId);
  assert.ok(draft?.status === "committed" && draft.resolution?.decision === "present");
  if (decision === "changed") eligibility.eid = "10899999";
  world.probeResults.push(submissionAbsence());
  await resume();
  const done = database.authority.runs.get(runId);
  assert.ok(done?.lifecycle.state === "terminal" && done.lifecycle.outcome === "done", JSON.stringify(done?.lifecycle));
  assert.deepEqual(database.authority.writeIntents.get(draft.writeIntentId), draft);
  const save = "commit-click:ucpath.write-fixture.save";
  const effects = world.events.filter(event => event === "read:absent" || event.startsWith("commit-click:"));
  assert.deepEqual(effects, ["read:absent", save, "read:absent", ...(decision === "approved" ? [`${save}-submit`] : [])]);
  assert.equal(database.authority.writeIntents.listByRun(runId).length, decision === "approved" ? 2 : 1);
});
it.each(["missing read", "missing park", "wrong implementation", "missing publication"])("holds draft approval with %s evidence", async damage => {
  const { h, database, world, runId } = await confirmedDraft("bound", true);
  const before = [...world.events], intents = database.authority.writeIntents.listByRun(runId);
  const getPublication = vi.fn(() => undefined);
  const transaction = database.withAuthorityTransaction.bind(database);
  database.withAuthorityTransaction = work => transaction(repositories => work({ ...repositories,
    writeIntents: damage === "missing publication" ? { ...repositories.writeIntents, getPublication } : repositories.writeIntents,
    timelineEvents: { ...repositories.timelineEvents, page: input => repositories.timelineEvents.page(input).filter(({ payload }) =>
      !(damage === "missing park" && payload.kind === "write-parked")
      && !(damage === "missing read" && payload.kind === "checkpoint-recorded" && payload.checkpoint.nodeId === "eligible")) },
    runCheckpoints: { ...repositories.runCheckpoints, get: key => {
      const row = repositories.runCheckpoints.get(key);
      return damage === "wrong implementation" && row?.nodeId === "eligible" ? { ...row, implFingerprint: row.contractFingerprint } : row;
    } },
  }));
  await h.resume();
  const stopped = database.authority.runs.get(runId);
  assert.ok(stopped?.lifecycle.state === "terminal" && stopped.lifecycle.outcome === "failed");
  assert.equal(getPublication.mock.calls.length, damage === "missing publication" ? 1 : 0);
  if (damage === "missing publication") assert.match(stopped.lifecycle.errorSummary ?? "", /run-reference-review-write-proof-mismatch/u);
  assert.deepEqual(world.events, before);
  assert.deepEqual(database.authority.writeIntents.listByRun(runId), intents);
});
it("does not resume an unrelated gate from another step's confirmed receipt", async () => {
  const { h, database, world, runId } = await confirmedDraft("unrelated", true);
  const before = [...world.events];
  await h.resume();
  const stopped = database.authority.runs.get(runId);
  assert.ok(stopped?.lifecycle.state === "terminal" && stopped.lifecycle.outcome === "failed");
  assert.ok(typeof stopped.lifecycle.errorSummary === "string");
  assert.match(stopped.lifecycle.errorSummary, /cannot resume across transaction/u);
  assert.deepEqual(world.events, before);
  assert.equal(database.authority.writeIntents.listByRun(runId).length, 1);
});
it.each([true, false])("requires the next approval after confirming a draft when approved is %s", async approved => {
  const { h, database, world, runId } = await confirmedDraft(true, approved);
  const [gate] = database.authority.gateResults.listByRun(runId);
  assert.ok(gate && "commandId" in gate);
  assert.equal(database.authority.commands.matchesGateApproval({ ...gate, result: { ...gate.result, value: { approved: !approved } } }), false);
  const offset = world.events.length;
  world.probeResults.push(submissionAbsence());
  await h.resume();
  const done = database.authority.runs.get(runId);
  assert.ok(done?.lifecycle.state === "terminal" && done.lifecycle.outcome === "done", JSON.stringify(done?.lifecycle));
  assert.equal(world.events.slice(offset).filter(e => e === "read:absent").length, 1);
  assert.equal(world.events.filter(e => e.startsWith("commit-click:")).length, approved ? 2 : 1);
  assert.equal(database.authority.writeIntents.listByRun(runId).length, approved ? 2 : 1);
});
it("restores an unresolved request when target admission throws after an earlier write", async () => {
  let invalid = false;
  const { harness, runId, run, intent, kernel, world } = await parkedPhase(undefined, () => invalid ? "invalid" : WRITE_FIXTURE_EID);
  const check = (expectedVersion: number) => kernel.execute(resolutionCommand("recheck-write", {
    runId, expectedVersion, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {}));
  assert.equal(check(run.version).state, "applied");
  invalid = true;
  const before = [...world.events];
  await harness.resume();
  const held = harness.database.authority.runs.get(runId);
  assert.ok(held?.lifecycle.state === "parked-write", JSON.stringify(held?.lifecycle));
  const original = harness.database.authority.writeIntents.get(intent.writeIntentId);
  assert.ok(original?.status === "parked" && original.recheck === undefined && original.currentAttemptId === intent.currentAttemptId);
  assert.deepEqual(world.events, before);
  invalid = false;
  assert.equal(check(held.version).state, "applied");
  world.probeResults.push({ state: "present", proof: world.commitOutput });
  await harness.resume();
  assert.equal(harness.database.authority.writeIntents.get(intent.writeIntentId)?.status, "committed");
  assert.deepEqual(world.events.slice(before.length).filter(event => /probe|commit-click|prepare|verify/u.test(event)), ["probe"]);
});
it.each([1000, 60000])("reads changed eligibility again after approval at age %i without repeating the draft", async age => {
  const { h, database, world, runId, eligibility } = await confirmedDraft(true, true);
  h.clock.advanceWall(age);
  eligibility.eid = "10899999";
  const offset = world.events.length;
  await h.resume();
  const done = database.authority.runs.get(runId);
  assert.ok(done?.lifecycle.state === "terminal" && done.lifecycle.outcome === "done", JSON.stringify(done?.lifecycle));
  assert.deepEqual(world.events.slice(offset).filter(event => /read:|probe|commit-click|prepare|verify/u.test(event)), ["read:absent"]);
  assert.equal(database.authority.writeIntents.listByRun(runId).length, 1);
});
it("refuses stale checkpoint eligibility after confirming a draft and approving the next write", async () => {
  const { h, database, world, runId } = await confirmedDraft("checkpoint", true);
  h.clock.advanceWall(60000);
  const before = [...world.events];
  await h.resume();
  const stopped = database.authority.runs.get(runId);
  assert.ok(stopped?.lifecycle.state === "terminal" && stopped.lifecycle.outcome === "failed", JSON.stringify(stopped?.lifecycle));
  assert.ok(typeof stopped.lifecycle.errorSummary === "string");
  assert.match(stopped.lifecycle.errorSummary, /stale|freshness/iu);
  assert.deepEqual(world.events, before);
  assert.equal(database.authority.writeIntents.listByRun(runId).length, 1);
});
it("restores the original draft after target refusal and never reopens it on a later read failure", async () => {
  const { h, database, world, runId, eligibility } = await confirmedDraft(true, true, true);
  const [draft] = database.authority.writeIntents.listByRun(runId);
  assert.ok(draft?.status === "committed");
  eligibility.eid = "invalid";
  const before = [...world.events];
  await h.resume();
  const stopped = database.authority.runs.get(runId);
  assert.ok(stopped?.lifecycle.state === "terminal" && stopped.lifecycle.outcome === "failed");
  assert.deepEqual(database.authority.writeIntents.listByRun(runId), [draft]);
  assert.deepEqual(world.events, before);
});
async function requestedApprovedSubmission() {
  const { h, database, world, runId, eligibility } = await confirmedDraft(true, true);
  world.probeResults.push(submissionAbsence());
  world.afterCommitClickBeforeTaskSettlement = async () => { throw new Error("lost approved submission"); };
  await h.resume();
  const run = database.authority.runs.get(runId);
  assert.ok(run?.lifecycle.state === "parked-write", JSON.stringify(run?.lifecycle));
  assert.equal(world.events.filter(event => event.startsWith("commit-click:")).length, 2);
  const { writeIntentId, intentGeneration } = run.lifecycle;
  assert.equal(h.kernel.execute(resolutionCommand("recheck-write", {
    runId, expectedVersion: run.version, writeIntentId, intentGeneration }, {})).state, "applied");
  return { h, database, world, runId, eligibility, writeIntentId, intentGeneration };
}
it("keeps the submission parked without probing or resubmitting when a source replaces operator approval", async () => {
  const { h, database, world, runId, writeIntentId, intentGeneration } = await requestedApprovedSubmission();
  const [gate] = database.authority.gateResults.listByRun(runId);
  const run = database.authority.runs.get(runId);
  assert.ok(run && gate && "commandId" in gate);
  const original = database.authority.writeIntents.get(writeIntentId);
  assert.ok(original?.status === "parked");
  const { nodeId, gateId, expectedVersion, resolvedAt, result } = gate;
  const checkpointFingerprint = deriveGateResultCheckpointFingerprint(result);
  const spoof = SourceGateResultRecordSchema.parse({ runId, nodeId, gateId, expectedVersion, resolvedAt, result, checkpointFingerprint,
    source: { kind: "external", sourceId: "fixture", eventId: "event", eventDigest: checkpointFingerprint,
      correlationKey: "fixture", correlationDigest: checkpointFingerprint, attempt: run.envelope.attempt } });
  const read = continuation.readContinuationGate;
  const spy = vi.spyOn(continuation, "readContinuationGate").mockImplementation((repositories, envelope, id) =>
    envelope.runId === runId && id === nodeId ? spoof : read(repositories, envelope, id));
  const before = [...world.events];
  world.probeResults.push({ state: "unknown", reason: "offline", observedAt: WRITE_FIXTURE_NOW });
  try {
    await h.resume();
  } finally {
    spy.mockRestore();
  }
  assert.deepEqual(world.events, before);
  const held = database.authority.runs.get(runId);
  assert.ok(held?.lifecycle.state === "parked-write");
  assert.equal(held.lifecycle.writeIntentId, writeIntentId);
  assert.equal(held.lifecycle.intentGeneration, intentGeneration);
  const intent = database.authority.writeIntents.get(writeIntentId);
  assert.ok(intent?.status === "parked" && intent.recheck === undefined);
  assert.equal(intent.currentAttemptId, original.currentAttemptId);
  assert.equal(h.kernel.execute(resolutionCommand("recheck-write", {
    runId, expectedVersion: held.version, writeIntentId, intentGeneration }, {})).state, "applied");
  await h.resume();
  assert.deepEqual(world.events.slice(before.length).filter(event => /probe|commit-click/u.test(event)), ["probe"]);
  assert.equal(database.authority.writeIntents.get(writeIntentId)?.status, "parked");
});
it("uses the approved inputs without rereading eligibility when a later submission itself needs a receipt", async () => {
  const { h, database, world, runId, eligibility, writeIntentId } = await requestedApprovedSubmission();
  eligibility.eid = "10899999";
  h.clock.advanceWall(60000);
  const offset = world.events.length;
  world.probeResults.push({ state: "present", proof: world.commitOutput });
  await h.resume();
  const done = database.authority.runs.get(runId);
  assert.ok(done?.lifecycle.state === "terminal" && done.lifecycle.outcome === "done", JSON.stringify(done?.lifecycle));
  assert.equal(database.authority.writeIntents.get(writeIntentId)?.status, "committed");
  assert.deepEqual(world.events.slice(offset).filter(event => /read:|probe|commit-click|prepare|verify/u.test(event)), ["probe"]);
});
it("probes a parked write once after pause and resume without repeating submission", async () => {
  const h = await roundTrip();
  const { database, kernel, world } = h;
  const runId = WRITE_FIXTURE_RUN_ID;
  h.enqueue();
  for (const type of ["pause", "resume"]) {
    const run = database.authority.runs.get(runId);
    assert.ok(run);
    assert.equal(kernel.execute({ commandId: randomUUID(), requestedAt: WRITE_FIXTURE_NOW, requestedBy: "local-operator",
      source: "dashboard", family: "run", type, target: { runId, expectedVersion: run.version } }).state, "applied");
  }
  assert.ok(database.authority.runs.get(runId)?.envelope.continuation);
  world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  world.afterCommitClickBeforeTaskSettlement = async () => { throw new Error("lost submission receipt"); };
  await h.resume();
  const parked = database.authority.runs.get(runId);
  assert.ok(parked?.lifecycle.state === "parked-write" && parked.envelope.continuation);
  const intent = database.authority.writeIntents.get(parked.lifecycle.writeIntentId);
  assert.ok(intent?.status === "parked");
  assert.equal(kernel.execute(resolutionCommand("recheck-write", { runId, expectedVersion: parked.version,
    writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {})).state, "applied");
  assert.equal(world.events.filter(event => event.startsWith("commit-click:")).length, 1);
  const restarted = h.restart();
  const offset = world.events.length;
  world.probeResults.push({ state: "present", proof: world.commitOutput });
  await restarted.resume();
  assert.deepEqual(world.events.slice(offset).filter(event => /probe|commit-click|prepare|verify/u.test(event)), ["probe"]);
  assert.equal(world.events.filter(event => event.startsWith("commit-click:")).length, 1);
  const settled = restarted.database.authority.writeIntents.get(intent.writeIntentId);
  assert.ok(settled?.status === "committed" && settled.currentAttemptId === intent.currentAttemptId && settled.generation === intent.generation);
  const run = restarted.database.authority.runs.get(runId);
  assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
});
function releaseSource(h: Pick<Awaited<ReturnType<typeof roundTrip>>, "database" | "clock">, descriptor: ReturnType<typeof approvedWriteDescriptor>) {
  const { database, clock } = h;
  let deliver: Parameters<GateSourcePort["subscribe"]>[0] | undefined;
  const runtime = createGateSourceRuntime({ database, clock, descriptors: { resolve: () => descriptor },
    lifecycle: new RunRecordService({ database, clock, ids: { uuid: randomUUID }, publishQueued: () => {} }),
    ports: [{ kind: "external", sourceId: "release", bindCorrelation: () => WRITE_FIXTURE_EID,
      subscribe: async dispatch => {
        deliver = dispatch;
        return () => {};
      } }],
  });
  return { runtime, settle: async () => {
    const stop = await runtime.start(new AbortController().signal);
    try {
      const run = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
      assert.ok(run?.lifecycle.state === "parked-gate" && deliver);
      const outcome = await deliver({ eventId: randomUUID(), runId: run.envelope.runId, attempt: run.envelope.attempt,
        expectedVersion: PositiveIntSchema.parse(run.version), gateId: GateIdSchema.parse("approval"), event: { eid: WRITE_FIXTURE_EID, approved: true } });
      assert.equal(outcome.state, "settled");
    } finally {
      await stop();
    }
  } };
}
async function recoverApprovedRun(external: boolean, binding: ReturnType<typeof interruptedBinding>) {
  const descriptor = approvedWriteDescriptor(external, binding.prepare.bind(binding));
  const h = await roundTrip(descriptor, undefined, descriptor);
  const { database, kernel, clock } = h;
  const source = external ? releaseSource(h, descriptor) : undefined;
  h.enqueue();
  await h.resume(source?.runtime);
  const runId = WRITE_FIXTURE_RUN_ID;
  const parked = database.authority.runs.get(runId);
  const node = descriptorRuntimeNodes(descriptor).find(candidate => candidate.id === "approval");
  assert.ok(parked?.lifecycle.state === "parked-gate" && node?.kind === "gate");
  if (source) await source.settle();
  else {
    const answer = { commandId: randomUUID(), family: "gate", type: "resolve-gate", source: "dashboard",
      requestedBy: "local-operator", requestedAt: WRITE_FIXTURE_NOW, target: { runId, expectedVersion: parked.version, gateId: node.id },
      payload: { result: { schemaHash: deriveSchemaHash(node.result, "output"), value: { approved: true } } } };
    assert.equal(kernel.execute(answer).state, "applied");
    assert.equal(kernel.execute(answer).state, "already-applied");
  }
  const lifecycle = new RunRecordService({ database, clock, ids: { uuid: randomUUID },
    resolveDescriptor: id => id === descriptor.id ? descriptor : undefined, publishQueued: () => {} });
  const { workerId } = testWorkerLifetime(database, descriptor.id, 1);
  const claim = lifecycle.claimNext({ commandId: randomUUID(), workflow: descriptor.id, workerId, runtimeConfig: selectRunRuntime(database.authority) });
  assert.ok(claim.state === "applied" && claim.run.envelope.runId === runId);
  const interrupted = database.withAuthorityTransaction(repositories => repositories.runs.transition({
    runId, expectedVersion: claim.run.version, now: WRITE_FIXTURE_NOW, claim: { workerId, claimGeneration: claim.run.claimGeneration },
    lifecycle: { state: "terminal", outcome: "interrupted", endedAt: WRITE_FIXTURE_NOW },
  }));
  assert.ok(interrupted.state === "applied");
  const result = recordHistoricalRecover({ database, clock, lifecycle }, descriptor, { commandId: randomUUID(), family: "run", type: "recover-run",
    source: "dashboard", requestedBy: "local-operator", requestedAt: WRITE_FIXTURE_NOW, target: { runId, expectedVersion: interrupted.run.version } });
  assert.ok(result.state === "applied");
  const target = result.affectedTargets[0];
  assert.ok(target?.family === "run" && target.runId !== runId);
  assert.equal(database.authority.runs.get(target.runId)?.envelope.continuation?.gates[0]?.runId, runId);
  return { h, runId: target.runId };
}
async function queuedApprovedWrite(external = false, binding = interruptedBinding()) {
  const { h, runId } = await recoverApprovedRun(external, binding);
  const { world, database, kernel } = h;
  world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  world.afterCommitClickBeforeTaskSettlement = async () => { throw new Error("lost submission reply"); };
  await h.resume();
  const parked = database.authority.runs.get(runId);
  assert.ok(parked?.lifecycle.state === "parked-write");
  const { writeIntentId, intentGeneration } = parked.lifecycle;
  const original = database.authority.writeIntents.get(writeIntentId);
  assert.ok(original?.status === "parked");
  const request = resolutionCommand("recheck-write", { runId, expectedVersion: parked.version, writeIntentId, intentGeneration }, {});
  assert.equal(kernel.execute(request).state, "applied");
  assert.equal(kernel.execute(request).state, "already-applied");
  return { h, parked, world, writeIntentId, intentGeneration, original, runId };
}
async function restartedApprovedWrite(external = false) {
  const { h, world, writeIntentId, intentGeneration, original, runId } = await queuedApprovedWrite(external);
  const restarted = h.restart();
  return { restarted, world, writeIntentId, intentGeneration, original, runId, clock: h.clock };
}

it("probes once after restart using the interrupted run's original approval", async () => {
  const { restarted, world, writeIntentId, intentGeneration, original, runId } = await restartedApprovedWrite();
  const { authority } = restarted.database;
  const [gate] = authority.gateResults.listByRun(WRITE_FIXTURE_RUN_ID);
  assert.ok(gate && "commandId" in gate && gate.runId !== runId);
  assert.equal(authority.commands.matchesGateApproval(gate), true);
  const offset = world.events.length;
  world.probeResults.push({ state: "present", proof: world.commitOutput });
  await restarted.resume();
  assert.deepEqual(world.events.slice(offset).filter(event => /probe|commit-click|prepare|verify/u.test(event)), ["probe"]);
  assert.equal(world.events.filter(event => event.startsWith("commit-click:")).length, 1);
  assert.deepEqual(authority.gateResults.listByRun(gate.runId), [gate]);
  const settled = restarted.database.authority.writeIntents.get(writeIntentId);
  assert.ok(settled?.status === "committed" && settled.currentAttemptId === original.currentAttemptId && settled.generation === intentGeneration);
  const done = restarted.database.authority.runs.get(runId);
  assert.ok(done?.lifecycle.state === "terminal" && done.lifecycle.outcome === "done");
});

it.each(["missing resolution", "mismatched resume", "mismatched source resume", "missing resume audit", "mismatched resume version"] as const)(
  "holds the recovered attempt before probing with a %s", async damage => {
    const external = damage === "mismatched source resume";
    const { restarted, world, original, writeIntentId, intentGeneration, runId, clock } = await restartedApprovedWrite(external);
    const { database } = restarted;
    const [gate] = database.authority.gateResults.listByRun(WRITE_FIXTURE_RUN_ID);
    assert.ok(gate && gate.runId !== runId);
    const resumeId = "source" in gate ? lifecycleCommandId("source-gate", {
      sourceKind: gate.source.kind, sourceId: gate.source.sourceId, eventId: gate.source.eventId,
      runId: gate.runId, gateId: gate.gateId, expectedVersion: gate.expectedVersion,
    }) : lifecycleCommandId("operator-gate", gate.commandId);
    const eventId = lifecycleCommandId("timeline-gate-resolved", "source" in gate ? resumeId : gate.commandId);
    const transaction = database.withAuthorityTransaction.bind(database);
    let intercepted = false;
    database.withAuthorityTransaction = work => transaction(repositories => work({
      ...repositories,
      timelineEvents: { ...repositories.timelineEvents, get: (...args) => {
        const record = repositories.timelineEvents.get(...args);
        if (damage !== "missing resolution" || args[0] !== eventId) return record;
        assert.equal(args[1], gate.runId);
        assert.equal(record?.source.kind, "native");
        intercepted = true;
        return undefined;
      } },
      lifecycleJournal: { ...repositories.lifecycleJournal, findAuditByCommand: id => {
        const audit = repositories.lifecycleJournal.findAuditByCommand(id);
        if (damage === "missing resolution" || id !== resumeId) return audit;
        assert.ok(audit && "kind" in audit && audit.kind === "run-lifecycle" && audit.result.kind === "run");
        assert.equal(audit.result.runId, gate.runId);
        assert.equal(audit.result.appliedVersion, gate.expectedVersion + 1);
        intercepted = true;
        if (damage === "missing resume audit") return undefined;
        if (damage === "mismatched resume version") {
          return { ...audit, result: { ...audit.result, appliedVersion: PositiveIntSchema.parse(gate.expectedVersion + 2) } };
        }
        return { ...audit, result: { ...audit.result, runId } };
      } },
    }));
    const before = [...world.events];
    world.probeResults.push({ state: "present", proof: world.commitOutput });
    try {
      await restarted.resume(external ? releaseSource({ database, clock }, approvedWriteDescriptor(true)).runtime : undefined);
    } finally {
      database.withAuthorityTransaction = transaction;
    }
    assert.equal(intercepted, true);
    assert.deepEqual(world.events, before);
    const held = database.authority.runs.get(runId);
    assert.ok(held?.lifecycle.state === "parked-write" && held.lifecycle.writeIntentId === writeIntentId);
    const intent = database.authority.writeIntents.get(writeIntentId);
    assert.ok(intent?.status === "parked" && intent.recheck === undefined && intent.generation === intentGeneration);
    assert.equal(intent.currentAttemptId, original.currentAttemptId);
  },
);

it.each(["actor", "foreign run", "lost probe reply"] as const)("keeps a recovered write parked on %s without another submission", async damage => {
  const { restarted, world, writeIntentId, intentGeneration, original, runId } = await restartedApprovedWrite();
  const { authority } = restarted.database;
  const [gate] = authority.gateResults.listByRun(WRITE_FIXTURE_RUN_ID);
  assert.ok(gate && "commandId" in gate);
  const altered = OperatorGateResultRecordSchema.parse({ ...gate, ...(damage === "actor" ? { resolvedBy: "other-operator" } : { runId: randomUUID() }) });
  const read = continuation.readContinuationGate;
  const spy = vi.spyOn(continuation, "readContinuationGate").mockImplementation((repositories, envelope, id) =>
    damage !== "lost probe reply" && envelope.runId === runId && id === gate.nodeId ? altered : read(repositories, envelope, id));
  const offset = world.events.length;
  world.probeResults.push({ state: "unknown", reason: "lost reply", observedAt: WRITE_FIXTURE_NOW });
  try {
    await restarted.resume();
  } finally {
    spy.mockRestore();
  }
  const expected = damage === "lost probe reply" ? ["probe"] : [];
  assert.deepEqual(world.events.slice(offset).filter(event => /probe|commit-click|prepare|verify/u.test(event)), expected);
  assert.equal(world.events.filter(event => event.startsWith("commit-click:")).length, 1);
  const held = authority.runs.get(runId);
  assert.ok(held?.lifecycle.state === "parked-write" && held.lifecycle.writeIntentId === writeIntentId);
  const intent = authority.writeIntents.get(writeIntentId);
  assert.ok(intent?.status === "parked" && intent.recheck === undefined && intent.generation === intentGeneration);
  assert.equal(intent.currentAttemptId, original.currentAttemptId);
});

it("probes once after restart with the original native source settlement", async () => {
  const { restarted, world, original, writeIntentId, intentGeneration, runId, clock } = await restartedApprovedWrite(true);
  const { database } = restarted;
  const source = releaseSource({ database, clock }, approvedWriteDescriptor(true)).runtime;
  const offset = world.events.length;
  world.probeResults.push({ state: "present", proof: world.commitOutput });
  await restarted.resume(source);
  assert.deepEqual(world.events.slice(offset), ["probe"]);
  const settled = database.authority.writeIntents.get(writeIntentId);
  assert.equal(world.events.filter(event => event.startsWith("commit-click:")).length, 1);
  assert.ok(settled?.status === "committed" && settled.currentAttemptId === original.currentAttemptId && settled.generation === intentGeneration);
  const done = database.authority.runs.get(runId);
  assert.ok(done?.lifecycle.state === "terminal" && done.lifecycle.outcome === "done");
});

it.each(["result", "missing event", "wrong trace", "wrong attempt"] as const)("holds a recovered source gate with %s damage before probing", async damage => {
  const { restarted, runId, world, original, writeIntentId, intentGeneration, clock } = await restartedApprovedWrite(true);
  const { database } = restarted;
  const source = releaseSource({ database, clock }, approvedWriteDescriptor(true)).runtime;
  const [gate] = database.authority.gateResults.listByRun(WRITE_FIXTURE_RUN_ID);
  assert.ok(gate && "source" in gate);
  assert.deepEqual(gate.result.value, { approved: true });
  const result = { ...gate.result, value: { approved: false } };
  const altered = SourceGateResultRecordSchema.parse({ ...gate, result, checkpointFingerprint: deriveGateResultCheckpointFingerprint(result) });
  const read = continuation.readContinuationGate;
  const spy = vi.spyOn(continuation, "readContinuationGate").mockImplementation((repositories, envelope, id) =>
    damage === "result" && envelope.runId === runId && id === gate.nodeId ? altered : read(repositories, envelope, id));
  let readSettlement = false;
  const transaction = database.withAuthorityTransaction.bind(database);
  database.withAuthorityTransaction = work => transaction(repositories => work({ ...repositories,
    timelineEvents: { ...repositories.timelineEvents, get: (...args) => {
      const record = repositories.timelineEvents.get(...args);
      if (record?.payload.kind !== "span" || record.payload.event.t !== "gate.resolved") return record;
      assert.equal(args[1], WRITE_FIXTURE_RUN_ID);
      readSettlement = true;
      if (damage === "result") return record;
      if (damage === "missing event") return undefined;
      const change = damage === "wrong trace" ? { traceId: "wf-090000-3333" } : { attempt: PositiveIntSchema.parse(record.payload.event.attempt + 1) };
      return { ...record, payload: { ...record.payload, event: { ...record.payload.event, ...change } } };
    } },
  }));
  const before = [...world.events];
  world.probeResults.push({ state: "present", proof: world.commitOutput });
  try {
    await restarted.resume(source);
  } finally {
    database.withAuthorityTransaction = transaction;
    spy.mockRestore();
  }
  assert.equal(readSettlement, true);
  assert.deepEqual(world.events, before);
  const held = database.authority.runs.get(runId);
  const intent = database.authority.writeIntents.get(writeIntentId);
  assert.ok(held?.lifecycle.state === "parked-write" && held.lifecycle.writeIntentId === writeIntentId);
  assert.ok(intent?.status === "parked" && intent.recheck === undefined && intent.currentAttemptId === original.currentAttemptId);
  assert.equal(intent.generation, intentGeneration);
});

it.each([[false, "cold"], [true, "cold"], [false, "held"], [true, "held"]] as const)("restores a paused successor with external approval %s through %s", async (external, recovery) => {
  const binding = interruptedBinding();
  const { h, parked, world, runId } = await queuedApprovedWrite(external, binding);
  binding.arm();
  const descriptor = approvedWriteDescriptor(external);
  const offset = world.events.length;
  await pauseAtPrerequisite(h.kernel, h.clock, ["submit-write"], () => h.resume(external ? releaseSource(h, descriptor).runtime : undefined));
  const { database } = h.restart();
  requireApprovalProof(database, descriptor, runId, h.clock);
  recoverInterruptedCheck({ ...h, database }, parked, descriptor, recovery);
  assert.deepEqual(world.events.slice(offset), []);
  assert.equal(world.events.filter(event => event.startsWith("commit-click:")).length, 1);
});
