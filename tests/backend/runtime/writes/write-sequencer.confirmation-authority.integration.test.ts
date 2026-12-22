import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { RunLifecycleRefusedError } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-lifecycle-outcome.js";
import { rebuildCommitInput } from "../../../../src/backend/runtime/writes/write-input-rebuild.js";
import { PostFenceWriteFailure } from "../../../../src/backend/runtime/writes/write-sequencer/write-failure.js";
import { recoverOwnIntent } from "../../../../src/backend/runtime/writes/write-sequencer/inline-write-recovery.js";
import { WriteParkedError } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { deriveWriteAuthorityReason, WriteIntentRecordSchema } from "../../../../src/rules/write-safety/write-safety.js";
import { taskImplFingerprint } from "../../../../src/workflow-kit/fingerprints.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { absentProbeEvidence, WRITE_FIXTURE_EID, WRITE_FIXTURE_FOREIGN_RECEIPT, WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID, WriteFixtureProbe } from "../../../support/fixtures/write-sequencer-contracts.js";
import { writeFixtureDescriptorWithDependencyAfterUnrelatedEdit as dependentDescriptor, writeFixtureQueuedRun, writeFixtureTransactionNode } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { createWriteSequencerTestWorld } from "../../../support/helpers/backend/write-sequencer-world.js";
import { recordingLogger } from "../../../support/helpers/phase1f-executor-harness.js";
import { fenceWriteFixture } from "../../../support/helpers/write-fence-fixture.js";

const { harness, claimRunning, contextFor, intentByKey, attemptingIntentFixture, cleanup } = createWriteSequencerTestWorld();
type Harness = Awaited<ReturnType<typeof harness>>;
type Context = ReturnType<typeof contextFor>;
type WriteSafety = Context["node"]["commit"]["uses"]["writeSafety"];
const proof = { transactionId: "T123456" };

afterEach(cleanup);

function withWriteSafety(context: Context, change: Partial<WriteSafety>): Context {
  const { commit } = context.node;
  const uses = { ...commit.uses, writeSafety: { ...commit.uses.writeSafety, ...change } };
  return { ...context, node: { ...context.node, commit: { ...commit, uses } } };
}

function requestStop(h: Harness, runId: string) {
  const current = h.database.authority.runs.get(runId);
  assert.ok(current);
  requireLifecycleApplied(testRunService(h.database, h.clock).transition({
    commandId: randomUUID(), runId, expectedVersion: current.version,
    lifecycle: { state: "terminal", outcome: "cancelled", endedAt: h.clock.now().toISOString() },
  }));
  assert.equal(h.database.authority.runs.get(runId)?.cancelRequested, true);
}

function checksPresence(context: Context, afterRead: () => void) {
  return withWriteSafety(context, { currentPresence: { scope: "every-reuse", failureCode: "WRITE_COMMITTED_EFFECT_ABSENT",
    matches: (retained: unknown, observed: unknown) => {
      afterRead();
      return canonicalJsonStringify(retained) === canonicalJsonStringify(observed);
    } } });
}

function refusedAsStopped(error: unknown) {
  assert.ok(error instanceof RunLifecycleRefusedError);
  assert.deepEqual(error.outcome, { state: "refused", refusal: { reason: "invalid-state" } });
  return true;
}

async function committedWrite() {
  const h = await harness();
  const owner = claimRunning(h.database, h.clock);
  const context = contextFor(owner.run, owner.claim);
  h.world.probeResults.push(absentProbeEvidence(h.clock.now().toISOString()));
  h.world.commitOutput = proof;
  const committed = await h.execute(context);
  const retained = intentByKey(h.database);
  assert.equal(retained?.status, "committed");
  h.world.events.length = 0;
  return { h, owner, context, committed, retained };
}

it.each(["an undeclared attribution", "another writer's record"] as const)("parks a matching record with %s", async source => {
  const h = await harness();
  const { run, claim } = claimRunning(h.database, h.clock);
  const original = attemptingIntentFixture(WRITE_FIXTURE_RUN_ID);
  assert.equal(fenceWriteFixture(h.database, original).state, "fenced");
  const undeclared = source === "an undeclared attribution";
  h.world.probeResults.push({ state: "present", proof: undeclared ? proof : { transactionId: WRITE_FIXTURE_FOREIGN_RECEIPT } });
  const context = contextFor(run, claim);

  await assert.rejects(h.execute(undeclared ? withWriteSafety(context, { attemptAttribution: undefined }) : context),
    (error: unknown) => error instanceof WriteParkedError && error.parkCode === "unknown");

  const parked = intentByKey(h.database);
  assert.ok(parked?.status === "parked");
  assert.equal(parked.currentAttemptId, original.attempt.writeAttemptId);
  assert.deepEqual(h.world.events, ["probe"]);
  assert.deepEqual(h.database.authority.runCheckpoints.listByItem(run.envelope.workflow, run.envelope.itemId), []);
});

async function recheckExactId(attemptAttribution: WriteSafety["attemptAttribution"]) {
  const h = await harness();
  const { run, claim } = claimRunning(h.database, h.clock);
  const context = withWriteSafety(contextFor(run, claim), { attemptAttribution });
  const intent = WriteIntentRecordSchema.parse({ ...attemptingIntentFixture(WRITE_FIXTURE_RUN_ID).intent, status: "parked",
    parkedCode: "unknown", message: "Save response lost",
    authorityReason: deriveWriteAuthorityReason("recovery-probe-unknown", "probe", "synthetic park"),
    recheck: { nodeId: context.node.id, commandId: randomUUID(), auditId: randomUUID(), expectedRunVersion: 1,
      requestedAt: WRITE_FIXTURE_NOW, transactionId: proof.transactionId } });
  assert.ok(intent.status === "parked");
  const settled = new Error("settled");

  const recover = () => recoverOwnIntent({ authority: h.database, clock: h.clock, log: recordingLogger().log }, {
    probe: { runLiveProbe: async () => ({ state: "present", proof }) },
    settlement: { parkAfterFence: async ({ failure }) => { throw failure; }, settleVerified: async () => { throw settled; } },
  }, { context, commitContract: context.node.commit.uses, commitInput: { eid: WRITE_FIXTURE_EID }, intent });

  return { recover, settled };
}

it("parks an exact ID that the declared attribution rejects", async () => {
  const { recover } = await recheckExactId(() => false);
  await assert.rejects(recover(), (error: unknown) => error instanceof PostFenceWriteFailure && error.parkCode === "unknown");
});

it.each([
  ["no attribution is declared", undefined],
  ["the declared attribution confirms it", () => true],
] as const)("settles an exact ID when %s", async (_case, attemptAttribution) => {
  const { recover, settled } = await recheckExactId(attemptAttribution);
  await assert.rejects(recover(), (error: unknown) => error === settled);
});

it("refuses to record a reuse when Stop lands after the current effect is confirmed", async () => {
  const { h, owner, retained } = await committedWrite();
  const current = h.database.authority.runs.get(owner.run.envelope.runId);
  assert.ok(current);
  assert.equal(h.database.authority.runs.transition({ runId: current.envelope.runId, expectedVersion: current.version,
    claim: owner.claim, now: WRITE_FIXTURE_NOW,
    lifecycle: { state: "terminal", outcome: "cancelled", endedAt: WRITE_FIXTURE_NOW } }).state, "applied");
  const fresh = claimRunning(h.database, h.clock, writeFixtureQueuedRun({ runId: randomUUID(), itemId: randomUUID() }));
  const { runId, workflow, itemId } = fresh.run.envelope;
  h.world.probeResults.push({ state: "present", proof });

  await assert.rejects(h.execute(checksPresence(contextFor(fresh.run, fresh.claim), () => requestStop(h, runId))), refusedAsStopped);

  assert.deepEqual(h.world.events, ["probe"]);
  assert.deepEqual(h.database.authority.runCheckpoints.listByItem(workflow, itemId), []);
  assert.deepEqual(intentByKey(h.database), retained);
  assert.equal(h.database.authority.runs.get(runId)?.lifecycle.state, "running");
});

it("refuses a checkpoint replay when Stop lands after the current effect is confirmed", async () => {
  const { h, context, retained } = await committedWrite();
  h.world.probeResults.push({ state: "present", proof });
  await assert.rejects(h.execute(checksPresence(context, () => requestStop(h, WRITE_FIXTURE_RUN_ID))), refusedAsStopped);
  assert.deepEqual(h.world.events, ["probe"]);
  assert.deepEqual(intentByKey(h.database), retained);
});

it("writes nothing during a checkpoint replay, so a later Stop is refused at the next transaction boundary", async () => {
  const { h, context, committed, retained } = await committedWrite();
  const { workflow, itemId } = context.run.envelope;
  const before = { run: h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID),
    checkpoints: h.database.authority.runCheckpoints.listByItem(workflow, itemId) };
  h.world.probeResults.push({ state: "present", proof });
  assert.deepEqual(await h.execute(checksPresence(context, () => undefined)), committed);
  assert.deepEqual({ run: h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID),
    checkpoints: h.database.authority.runCheckpoints.listByItem(workflow, itemId) }, before);
  requestStop(h, WRITE_FIXTURE_RUN_ID);
  h.world.events.length = 0;
  await assert.rejects(h.execute(context), refusedAsStopped);
  assert.deepEqual(h.world.events, []);
  assert.deepEqual(intentByKey(h.database), retained);
});

it("rebuilds an interrupted write only from the prerequisite checkpoint its attempt recorded", async () => {
  const h = await harness();
  const queued = writeFixtureQueuedRun();
  const { run: claimed } = claimRunning(h.database, h.clock, queued);
  const run = { ...claimed, envelope: { ...claimed.envelope, contractFingerprint: dependentDescriptor.contractFingerprint } };
  const { authority } = h.database;
  const checkpoint = (claimGeneration: number) => authority.runCheckpoints.insert({
    workflowId: run.envelope.workflow, itemId: run.envelope.itemId, nodeId: "probe-evidence", attempt: run.envelope.attempt,
    claimGeneration, runId: run.envelope.runId, descriptorVersion: dependentDescriptor.version,
    contractFingerprint: dependentDescriptor.contractFingerprint, implFingerprint: taskImplFingerprint(WriteFixtureProbe),
    output: { schemaHash: deriveSchemaHash(WriteFixtureProbe.output, "output"), value: absentProbeEvidence(WRITE_FIXTURE_NOW) },
    provenance: [], writtenAt: WRITE_FIXTURE_NOW,
  });
  const recordedAt = () => authority.timelineEvents.page({ runId: run.envelope.runId, after: 0, limit: 100 })
    .filter(event => event.payload.kind === "checkpoint-recorded").map(event => event.recordedAt);
  assert.equal(checkpoint(run.claimGeneration).state, "inserted");
  const intent = WriteIntentRecordSchema.parse({ ...attemptingIntentFixture(WRITE_FIXTURE_RUN_ID).intent, fencedAt: recordedAt()[0] });
  const rebuild = (repositories: Parameters<typeof rebuildCommitInput>[0]) =>
    rebuildCommitInput(repositories, dependentDescriptor, writeFixtureTransactionNode(dependentDescriptor), { run, intent });
  const refused = expect.objectContaining({ failure: expect.objectContaining({ category: "missing-evidence" }) });

  assert.deepEqual(rebuild(authority), { eid: WRITE_FIXTURE_EID });
  const { runCheckpoints, gateResults, runs } = authority;
  expect(() => rebuild({ runCheckpoints, gateResults, runs })).toThrow(refused);
  assert.equal(checkpoint(run.claimGeneration + 1).state, "inserted");
  assert.equal(recordedAt().length, 2);
  expect(() => rebuild(authority)).toThrow(refused);
});
