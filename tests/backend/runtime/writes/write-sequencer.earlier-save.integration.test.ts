import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { defineTaskContract } from "../../../../src/models/task/task-contract.js";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { repeatEvidenceDigest } from "../../../../src/models/run/rerun.js";
import { ucpathTerminationIdempotencyKey } from "../../../../src/models/systems/ucpath/create-termination.js";
import { ucpathHireKey, UcpathHireQuerySchema } from "../../../../src/models/ui/ucpath-hire.js";
import { UcpathTerminationTargetSchema } from "../../../../src/models/ui/ucpath-smart-hr-termination.js";
import { OnboardingReadHirePlan } from "../../../../src/models/workflows/onboarding/read-hire-plan.js";
import { deriveIdempotencyKeyDigest } from "../../../../src/rules/write-safety/write-safety.js";
import { TaskError } from "../../../../src/workflow-kit/errors.js";
import { UUID_5 } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { absentProbeEvidence, WriteFixtureCommit, WRITE_FIXTURE_NODE_ID, WRITE_FIXTURE_NOW } from "../../../support/fixtures/write-sequencer-contracts.js";
import { WRITE_FIXTURE_MOVED_EID, writeFixtureDescriptorWithMovedKeySameContract, writeFixtureQueuedRun } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { createWriteSequencerTestWorld } from "../../../support/helpers/backend/write-sequencer-world.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { releaseSeededWriteOwners } from "../../../support/helpers/timeline-write-fixture.js";
import { fenceWriteFixture, writeFenceFixtureInput } from "../../../support/helpers/write-fence-fixture.js";
import { overlay } from "./write-sequencer.stale-authority.js";

const { harness, claimRunning, contextFor, attemptingIntentFixture, cleanup, intentByKey } = createWriteSequencerTestWorld();
afterEach(cleanup);
const workers = createParkedWriteRoundTripTestWorld();
afterEach(workers.cleanup);
type World = Awaited<ReturnType<typeof harness>>;

function hire(effectiveDate: string) {
  return ucpathHireKey(UcpathHireQuerySchema.parse({ mode: "new-hire", expectedName: "Fixture Hire", emplId: null,
    employee: { ...OnboardingReadHirePlan.example.employee, effectiveDate } }));
}

function termination(effectiveDate: string) {
  return ucpathTerminationIdempotencyKey(UcpathTerminationTargetSchema.parse({ emplId: "10800000", expectedName: "Synthetic Person",
    emplRecord: "0", effectiveDate, template: "UC_VOL_TERM", reasonCode: "Resign - Attend School",
    lastDateWorked: "06/10/2026", initiatorComments: "Synthetic termination" }));
}

function queueAbsence(h: Pick<World, "world">, key: string) {
  const absent = absentProbeEvidence(WRITE_FIXTURE_NOW);
  h.world.probeResults.push({ ...absent, evidence: { ...absent.evidence, idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", key) } });
}

async function datedWrite(key: string) {
  const { id, title, effect, input, output, errorCodes, subject, scenarios, writeSafety, example } = WriteFixtureCommit;
  const commit = defineTaskContract({ id, title, effect, input, output, errorCodes, subject, scenarios, example,
    writeSafety: { ...writeSafety, idempotency: { ...writeSafety.idempotency, key: () => key } } });
  const h = await harness({ commit });
  queueAbsence(h, key);
  const keyed = (context: ReturnType<typeof contextFor>) => ({
    ...context, node: { ...context.node, commit: { ...context.node.commit, uses: commit } },
  });
  return { h, keyed };
}

function fence(h: World, key: string, runId: string = UUID_5) {
  const { intent, attempt } = attemptingIntentFixture(runId);
  const changed = { ...intent, idempotencyKey: key, idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", key) };
  assert.equal(fenceWriteFixture(h.database, { intent: changed, attempt }).state, "fenced");
  return intent.writeIntentId;
}

function rerun(source: RunRecord, warnings: unknown[] = []) {
  const queued = RunRecordSchema.parse(writeFixtureQueuedRun({ runId: randomUUID(), itemId: randomUUID() }));
  return RunRecordSchema.parse({ ...queued, envelope: { ...queued.envelope, sourceBound: {
    source: { runId: source.envelope.runId, expectedVersion: source.version, intent: "rerun", selectedStepKeys: [WRITE_FIXTURE_NODE_ID] },
    warnings, warningDigest: "a".repeat(64), acknowledgment: "a".repeat(64), confirmationCommandId: randomUUID(),
  } } });
}

function refused(id: string) {
  return (error: unknown) => {
    assert.ok(error instanceof TaskError, String(error));
    assert.equal(error.code, "EARLIER_SAVE_UNRESOLVED");
    assert.equal(error.earlierWriteIntentId, id);
    return true;
  };
}

it.each([
  { task: "hire", key: hire, dryRun: false },
  { task: "termination", key: termination, dryRun: false },
  { task: "termination preview", key: termination, dryRun: true },
])("stops an ordinary $task before staging after an effective date change", async ({ key, dryRun }) => {
  const { h, keyed } = await datedWrite(key("06/12/2026"));
  const id = fence(h, key("06/11/2026"));
  releaseSeededWriteOwners(h.database, WRITE_FIXTURE_NOW);
  assert.equal(h.database.authority.writeIntents.get(id)?.status, "parked");
  const queued = RunRecordSchema.parse(writeFixtureQueuedRun({ itemId: UUID_5, dryRun }));
  const { run, claim } = claimRunning(h.database, h.clock, { ...queued, envelope: { ...queued.envelope, attempt: 2 } });
  const context = keyed(contextFor(run, claim, undefined, dryRun));
  assert.notEqual(key("06/11/2026"), key("06/12/2026"));
  await assert.rejects((dryRun ? h.executeDryRun : h.execute)(context), refused(id));
  assert.deepEqual(h.world.events, []);
  assert.deepEqual(h.database.authority.writeIntents.listByRun(run.envelope.runId), []);
});

it("blocks a changed item through two Reruns", async () => {
  const { h, keyed } = await datedWrite(hire("06/12/2026"));
  const id = fence(h, hire("06/11/2026"));
  releaseSeededWriteOwners(h.database, WRITE_FIXTURE_NOW);
  const first = h.database.authority.runs.get(UUID_5);
  assert.ok(first);
  const second = claimRunning(h.database, h.clock, rerun(first));
  const ended = h.database.authority.runs.transition({ runId: second.run.envelope.runId, expectedVersion: second.run.version,
    claim: second.claim, now: WRITE_FIXTURE_NOW, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: WRITE_FIXTURE_NOW } });
  assert.ok(ended.state === "applied");
  const third = claimRunning(h.database, h.clock, rerun(ended.run));
  await assert.rejects(h.execute(keyed(contextFor(third.run, third.claim))), refused(id));
  assert.deepEqual(h.world.events, []);
});

it("refuses a changed key after the worker and database restart", async () => {
  const h = await workers.roundTrip();
  assert.equal((await h.park()).outcomes[0]?.state, "parked-write");
  const earlier = workers.parkedIntent(h.database);
  const runId = randomUUID();
  h.enqueue(runId, 2);
  delete h.world.commitThrows;
  h.world.subjectEid = WRITE_FIXTURE_MOVED_EID;
  queueAbsence(h, `${WRITE_FIXTURE_MOVED_EID}|fixture-termination`);
  const restarted = h.restart(writeFixtureDescriptorWithMovedKeySameContract);
  const before = h.world.events.length;
  assert.equal((await restarted.resume()).outcomes[0]?.state, "failed");
  const [failure] = restarted.database.authority.failures.listByRun(runId);
  assert.equal(failure?.code, "EARLIER_SAVE_UNRESOLVED");
  assert.equal(failure.earlierWriteIntentId, earlier.writeIntentId);
  assert.deepEqual(h.world.events.slice(before), []);
});

it("stops an acknowledged repeat of a committed first save while a later save is parked", async () => {
  const h = await harness();
  const original = claimRunning(h.database, h.clock);
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  await h.execute(contextFor(original.run, original.claim));
  const first = intentByKey(h.database);
  assert.ok(first?.status === "committed");
  const id = fence(h, "later-save", original.run.envelope.runId);
  releaseSeededWriteOwners(h.database, WRITE_FIXTURE_NOW);
  const source = h.database.authority.runs.get(original.run.envelope.runId);
  assert.ok(source);
  const warning = { nodeId: WRITE_FIXTURE_NODE_ID, taskId: first.taskId, system: first.system, businessKeyDigest: first.idempotencyKeyDigest,
    writeIntentId: first.writeIntentId, evidenceDigest: repeatEvidenceDigest(first, []) };
  const next = claimRunning(h.database, h.clock, rerun(source, [warning]));
  h.world.events.length = 0;
  h.world.probeResults.push({ state: "present", proof: first.completionProof.value });
  h.world.commitOutput = { transactionId: "T654321" };
  await assert.rejects(h.execute(contextFor(next.run, next.claim)), refused(id));
  assert.deepEqual(h.world.events, []);
  assert.deepEqual(intentByKey(h.database), first);
});

it("allows a different save only after the operator answers the earlier attempt", async () => {
  const h = await harness();
  const id = fence(h, "earlier-save");
  const source = h.database.authority.runs.get(UUID_5);
  assert.ok(source);
  const { run, claim } = claimRunning(h.database, h.clock, rerun(source));
  const context = contextFor(run, claim);
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  await assert.rejects(h.execute(context), refused(id));
  assert.deepEqual([...h.world.events], []);
  h.database.authority.writeIntents.settleRetryable({ writeIntentId: id, generation: 1, expectedVersion: 1, now: WRITE_FIXTURE_NOW,
    settlement: { state: "operator-confirmed-absent", writeIntentId: id, generation: 1, operator: "local-operator", confirmedAt: WRITE_FIXTURE_NOW } });
  await h.execute(context);
  assert.equal(intentByKey(h.database)?.status, "committed");
  assert.equal(h.world.events.filter(event => event.startsWith("commit-click:")).length, 1);
});

it("stops a new batch member when a different member of the source batch has an unclear save", async () => {
  const queued = RunRecordSchema.parse(writeFixtureQueuedRun({ runId: randomUUID(), itemId: randomUUID() }));
  const batch = RunRecordSchema.parse({ ...queued, envelope: { ...queued.envelope, workflow: "batch-fixture", shape: "operation" } });
  const member = (parent: RunRecord, run: RunRecord) => ({ ...run, envelope: { ...run.envelope, shape: "operation-member",
    parent: { runId: parent.envelope.runId, tracePrefix: parent.envelope.traceId, edgeId: "members" } } });
  const h = await harness({ authority: database => {
    const { runs } = database.authority;
    const listChildren = (id: string) => {
      if (id !== batch.envelope.runId) return runs.listChildren(id);
      const previous = runs.get(UUID_5);
      assert.ok(previous);
      return [RunRecordSchema.parse(member(batch, previous))];
    };
    const authority = overlay(database.authority, { runs: overlay(runs, { listChildren }) });
    return overlay(database, { authority, withAuthorityTransaction: database.withAuthorityTransaction.bind(database) });
  } });
  assert.equal(h.database.authority.runs.enqueue(batch).state, "inserted");
  const id = fence(h, "original-member-save");
  releaseSeededWriteOwners(h.database, WRITE_FIXTURE_NOW);
  const planned = rerun(batch);
  const next = RunRecordSchema.parse({ ...planned, envelope: { ...planned.envelope, workflow: batch.envelope.workflow, shape: "operation" } });
  assert.equal(h.database.authority.runs.enqueue(next).state, "inserted");
  const { run, claim } = claimRunning(h.database, h.clock);
  const context = contextFor(RunRecordSchema.parse(member(next, run)), claim);
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  await assert.rejects(h.execute(context), refused(id));
  assert.deepEqual(h.world.events, []);
});

it("fails closed before staging if the source run is missing", async () => {
  const h = await harness();
  const missing = RunRecordSchema.parse(writeFixtureQueuedRun());
  const { run, claim } = claimRunning(h.database, h.clock, rerun(missing));
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  await assert.rejects(h.execute(contextFor(run, claim)), { name: "RunContinuationRefusedError", code: "RUN_CONTINUATION_REFUSED" });
  assert.deepEqual(h.world.events, []);
});

it("refuses a save that starts between preparation and the write fence", async () => {
  const h = await harness({ onCapture: async boundary => {
    if (boundary === "before-submit") fence(h, "late-save");
  } });
  const initial = attemptingIntentFixture(UUID_5);
  writeFenceFixtureInput(h.database, initial);
  const source = h.database.authority.runs.get(UUID_5);
  assert.ok(source);
  const { run, claim } = claimRunning(h.database, h.clock, rerun(source));
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  await assert.rejects(h.execute(contextFor(run, claim)), refused(initial.intent.writeIntentId));
  assert.ok(h.world.events.includes("prepare"));
  assert.ok(!h.world.events.some(event => event.startsWith("commit-click:")));
  assert.deepEqual(h.database.authority.writeIntents.listByRun(run.envelope.runId), []);
});
