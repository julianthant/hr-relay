import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it } from "vitest";
import { checkEarlierSaves, earlierSaveChecker, type EarlierSaveRepositories } from "../../../../src/backend/storage/sqlite/earlier-save.js";
import { otherUnresolvedSave } from "../../../../src/backend/runs/queries/run-detail/failure-retry.js";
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
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { absentProbeEvidence, WriteFixtureCommit, WRITE_FIXTURE_NODE_ID, WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { WRITE_FIXTURE_MOVED_EID, writeFixtureDescriptorWithMovedKeySameContract, writeFixtureQueuedRun } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { createWriteSequencerTestWorld } from "../../../support/helpers/backend/write-sequencer-world.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { releaseSeededWriteOwners } from "../../../support/helpers/timeline-write-fixture.js";
import { fenceWriteFixture, seedCorruptWriteFenceFixture, writeFenceFixtureInput } from "../../../support/helpers/write-fence-fixture.js";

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

type Stored = Pick<World, "database">;

function queuedRun(itemId: string = randomUUID(), attempt = 1) {
  const queued = RunRecordSchema.parse(writeFixtureQueuedRun({ runId: randomUUID(), itemId }));
  return RunRecordSchema.parse({ ...queued, envelope: { ...queued.envelope, attempt } });
}

function memberOf(parent: RunRecord, run: RunRecord) {
  return RunRecordSchema.parse({ ...run, envelope: { ...run.envelope, shape: "operation-member",
    parent: { runId: parent.envelope.runId, tracePrefix: parent.envelope.traceId, edgeId: "members" } } });
}

function storedBatch(h: Stored, run: RunRecord) {
  const batch = RunRecordSchema.parse({ ...run, envelope: { ...run.envelope, workflow: "batch-fixture", shape: "operation" } });
  assert.equal(h.database.authority.runs.enqueue(batch).state, "inserted");
  return batch;
}

function endedRun(h: World, queued: RunRecord, beforeEnd?: (run: RunRecord) => void) {
  const { run, claim } = claimRunning(h.database, h.clock, queued);
  beforeEnd?.(run);
  const ended = h.database.authority.runs.transition({ runId: run.envelope.runId, expectedVersion: run.version,
    claim, now: WRITE_FIXTURE_NOW, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: WRITE_FIXTURE_NOW } });
  assert.ok(ended.state === "applied");
  return ended.run;
}

function fenceSave(h: Stored, { envelope }: RunRecord, key: string) {
  const { intent, attempt } = attemptingIntentFixture(envelope.runId, { runAttempt: envelope.attempt });
  assert.equal(fenceWriteFixture(h.database, { attempt, intent: { ...intent, itemId: envelope.itemId,
    idempotencyKey: key, idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", key) } }).state, "fenced");
  return intent.writeIntentId;
}

function storeMemberSave(h: Stored, member: RunRecord | undefined, key: string) {
  assert.ok(member);
  const { runId, itemId } = member.envelope;
  const { intent, attempt } = attemptingIntentFixture(runId, { intentId: randomUUID() });
  const writeAttemptId = randomUUID();
  seedCorruptWriteFenceFixture(h.database, { attempt: { ...attempt, writeAttemptId }, intent: { ...intent, itemId, currentAttemptId: writeAttemptId,
    idempotencyKey: key, idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", key) } }, DatabaseSync);
  return intent.writeIntentId;
}

function parkSave(h: Stored, run: RunRecord, key: string) {
  const id = fenceSave(h, run, key);
  releaseSeededWriteOwners(h.database, WRITE_FIXTURE_NOW);
  assert.equal(h.database.authority.writeIntents.get(id)?.status, "parked");
  return id;
}

function countedReads({ database: { authority } }: Stored) {
  const reads = { runs: 0, items: 0, startedFrom: 0, deletedRuns: 0, deletedItems: 0, unresolved: 0 };
  const repositories: EarlierSaveRepositories = {
    runs: {
      get: id => { reads.runs += 1; return authority.runs.get(id); },
      listByItem: item => { reads.items += 1; return authority.runs.listByItem(item); },
      listChildren: id => authority.runs.listChildren(id),
      listStartedFrom: workflow => { reads.startedFrom += 1; return authority.runs.listStartedFrom(workflow); },
    },
    deletedRuns: {
      listStartedFrom: workflow => authority.deletedRuns.listStartedFrom(workflow),
      get: id => { reads.deletedRuns += 1; return authority.deletedRuns.get(id); },
      listByItem: item => { reads.deletedItems += 1; return authority.deletedRuns.listByItem(item); },
    },
    writeIntents: { listOpenByRun: id => authority.writeIntents.listOpenByRun(id),
      listUnresolved: () => { reads.unresolved += 1; return authority.writeIntents.listUnresolved(); } },
  };
  return { reads, repositories };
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

it.each([true, false])("links the same key under another item before staging, preview %s", async dryRun => {
  const key = hire("06/12/2026");
  const { h, keyed } = await datedWrite(key);
  const id = fence(h, key);
  const queued = RunRecordSchema.parse(writeFixtureQueuedRun({ itemId: randomUUID(), dryRun }));
  const { run, claim } = claimRunning(h.database, h.clock, queued);
  await assert.rejects((dryRun ? h.executeDryRun : h.execute)(keyed(contextFor(run, claim, undefined, dryRun))), refused(id));
  assert.deepEqual(h.world.events, []);
});

it("blocks a changed item through two Reruns", async () => {
  const { h, keyed } = await datedWrite(hire("06/12/2026"));
  const id = fence(h, hire("06/11/2026"));
  releaseSeededWriteOwners(h.database, WRITE_FIXTURE_NOW);
  const first = h.database.authority.runs.get(UUID_5);
  assert.ok(first);
  const third = claimRunning(h.database, h.clock, rerun(endedRerun(h, first)));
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

function settleAbsent(h: World, id: string) {
  h.database.authority.writeIntents.settleRetryable({ writeIntentId: id, generation: 1, expectedVersion: 1, now: WRITE_FIXTURE_NOW,
    settlement: { state: "operator-confirmed-absent", writeIntentId: id, generation: 1, operator: "local-operator", confirmedAt: WRITE_FIXTURE_NOW } });
}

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
  settleAbsent(h, id);
  await h.execute(context);
  assert.equal(intentByKey(h.database)?.status, "committed");
  assert.equal(h.world.events.filter(event => event.startsWith("commit-click:")).length, 1);
});

it("stops a new batch member with the same few reads for a source batch of 100 stored members", async () => {
  const h = await harness();
  const sourceBatch = storedBatch(h, queuedRun());
  const members = Array.from({ length: 100 }, () => memberOf(sourceBatch, queuedRun()));
  for (const member of members) assert.equal(h.database.authority.runs.enqueue(member).state, "inserted");
  assert.equal(h.database.authority.runs.listChildren(sourceBatch.envelope.runId).length, 100);
  const nextBatch = storedBatch(h, rerun(sourceBatch));
  const own = memberOf(nextBatch, queuedRun());
  const settled = countedReads(h);
  assert.equal(checkEarlierSaves(settled.repositories, own).state, "clear");
  assert.deepEqual(settled.reads, { runs: 2, items: 0, startedFrom: 0, deletedRuns: 0, deletedItems: 0, unresolved: 1 });
  const id = storeMemberSave(h, members.at(-1), "original-member-save");
  const { reads, repositories } = countedReads(h);
  const check = checkEarlierSaves(repositories, own);
  assert.ok(check.state === "unresolved");
  assert.equal(check.save.writeIntentId, id);
  assert.deepEqual(reads, { runs: 3, items: 4, startedFrom: 2, deletedRuns: 0, deletedItems: 4, unresolved: 1 });
});

it("reads each run and item once while it compares ten unresolved saves of one batch", async () => {
  const h = await harness();
  const batch = storedBatch(h, queuedRun());
  const members = Array.from({ length: 10 }, () => memberOf(batch, queuedRun()));
  for (const [index, member] of members.entries()) {
    assert.equal(h.database.authority.runs.enqueue(member).state, "inserted");
    storeMemberSave(h, member, `member-save-${String(index)}`);
  }
  assert.equal(h.database.authority.writeIntents.listUnresolved().length, 10);
  const { reads, repositories } = countedReads(h);
  assert.equal(checkEarlierSaves(repositories, queuedRun()).state, "clear");
  assert.deepEqual(reads, { runs: 11, items: 12, startedFrom: 2, deletedRuns: 0, deletedItems: 12, unresolved: 1 });
});

it("reads each found workflow once while one checker walks a stored batch of many members", async () => {
  const h = await harness();
  const batch = storedBatch(h, queuedRun());
  const members = Array.from({ length: 20 }, () => memberOf(batch, queuedRun()));
  for (const member of members) assert.equal(h.database.authority.runs.enqueue(member).state, "inserted");
  storeMemberSave(h, members[0], "member-save");
  const { reads, repositories } = countedReads(h);
  const earlier = earlierSaveChecker(repositories);
  for (const member of [batch, ...members]) earlier(member);
  assert.equal(reads.startedFrom, 2);
});

it.each(["attempting", "parked", "retryable", "owner"])("ignores a damaged %s save of another workflow but stops its own item", async status => {
  const h = await harness();
  const { run } = claimRunning(h.database, h.clock, queuedRun());
  const id = fenceSave(h, run, "damaged-save");
  using raw = new DatabaseSync(h.authorityPath);
  if (status === "owner") assert.equal(raw.prepare("UPDATE write_intents SET run_id=NULL WHERE id=?").run(id).changes, 1);
  else assert.equal(raw.prepare("UPDATE write_intents SET status=?, payload_json='{}' WHERE id=?").run(status, id).changes, 1);
  const onboarding = RunRecordSchema.parse({ ...run, envelope: { ...run.envelope, runId: randomUUID(), workflow: "onboarding" } });
  assert.equal(checkEarlierSaves(h.database.authority, onboarding, () => true).state, "clear");
  assert.throws(() => checkEarlierSaves(h.database.authority, rerun(run), () => true), /Recorded save could not be read/u);
});

it("lets a save proceed when an unrelated run of the same workflow is damaged", async () => {
  const h = await harness();
  const unrelated = endedRun(h, queuedRun());
  using raw = new DatabaseSync(h.authorityPath);
  assert.equal(Number(raw.prepare("UPDATE runs SET envelope_json = ? WHERE id = ?").run("{}", unrelated.envelope.runId).changes), 1);
  const other = claimRunning(h.database, h.clock, queuedRun());
  parkSave(h, other.run, "unrelated-save");
  const { run, claim } = claimRunning(h.database, h.clock, queuedRun());
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  await h.execute(contextFor(run, claim));
  assert.equal(intentByKey(h.database)?.status, "committed");
});

it("stops the new batch member before staging", async () => {
  const h = await harness();
  const { run, claim } = claimRunning(h.database, h.clock, queuedRun());
  const sourceBatch = storedBatch(h, queuedRun());
  const first = memberOf(sourceBatch, queuedRun());
  assert.equal(h.database.authority.runs.enqueue(first).state, "inserted");
  const id = storeMemberSave(h, first, "original-member-save");
  const nextBatch = storedBatch(h, rerun(sourceBatch));
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  assert.equal(checkEarlierSaves(h.database.authority, memberOf(nextBatch, run), () => true).state, "unresolved");
  await assert.rejects(h.execute(contextFor(memberOf(nextBatch, run), claim)), refused(id));
  assert.deepEqual(h.world.events, []);
});

it("does not let members of one batch stop each other unless they share an item", async () => {
  const h = await harness();
  const batch = storedBatch(h, queuedRun());
  const first = memberOf(batch, queuedRun());
  assert.equal(h.database.authority.runs.enqueue(first).state, "inserted");
  storeMemberSave(h, first, "sibling-member-save");
  assert.equal(checkEarlierSaves(h.database.authority, memberOf(batch, queuedRun())).state, "clear");
  assert.equal(checkEarlierSaves(h.database.authority, memberOf(batch, queuedRun(first.envelope.itemId, 2))).state, "unresolved");
});

it("ignores an unclear save of an unrelated run", async () => {
  const h = await harness();
  const other = claimRunning(h.database, h.clock, queuedRun());
  parkSave(h, other.run, "unrelated-save");
  const { run, claim } = claimRunning(h.database, h.clock, queuedRun());
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  await h.execute(contextFor(run, claim));
  assert.equal(intentByKey(h.database)?.status, "committed");
});

it("stops a changed-item Rerun of an ordinary run whose item has an unclear save", async () => {
  const h = await harness();
  const first = claimRunning(h.database, h.clock, queuedRun());
  const id = parkSave(h, first.run, "first-date");
  const ordinary = endedRun(h, queuedRun(first.run.envelope.itemId, 2));
  const { run, claim } = claimRunning(h.database, h.clock, rerun(ordinary));
  assert.notEqual(run.envelope.itemId, first.run.envelope.itemId);
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  await assert.rejects(h.execute(contextFor(run, claim)), refused(id));
  assert.deepEqual(h.world.events, []);
});

const ordinaryStart = ({ envelope }: RunRecord) => queuedRun(envelope.itemId, envelope.attempt + 1);
const endedRerun = (h: World, source: RunRecord) => endedRun(h, rerun(source));
const endedRestart = (h: World, source: RunRecord) => endedRun(h, ordinaryStart(source));

const parkedRestart = (h: World, source: RunRecord) => parkSave(h, claimRunning(h.database, h.clock, ordinaryStart(source)).run, "corrected-date");

function retryOf({ envelope }: RunRecord) {
  const queued = queuedRun(envelope.itemId, envelope.attempt + 1);
  return RunRecordSchema.parse({ ...queued, envelope: { ...queued.envelope, retryOf: envelope.runId } });
}

function deleteRun(h: World, { envelope, version }: RunRecord) {
  return testRunService(h.database, h.clock).delete({ runId: envelope.runId, commandId: randomUUID(), expectedVersion: version });
}

it.each([
  { start: "Retry", link: "one Rerun", next: retryOf, between: endedRerun },
  { start: "Rerun with a new date", link: "one Rerun", next: rerun, between: endedRerun },
  { start: "Rerun with a new date", link: "two Reruns joined by an ordinary run", next: rerun,
    between: (h: World, source: RunRecord) => endedRerun(h, endedRestart(h, endedRerun(h, source))) },
])("stops a $start of the first run while an ordinary Start of the corrected item has an unclear save, linked by $link", async ({ next, between }) => {
  const h = await harness();
  const first = endedRun(h, queuedRun());
  const corrected = between(h, first);
  const id = parkedRestart(h, corrected);
  const { run, claim } = claimRunning(h.database, h.clock, next(first));
  assert.notEqual(run.envelope.itemId, corrected.envelope.itemId);
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  await assert.rejects(h.execute(contextFor(run, claim)), refused(id));
  assert.deepEqual(h.world.events, []);
});

it("stops an ordinary Start of a corrected item whose stopped Rerun came from the run with the unclear save", async () => {
  const h = await harness();
  const first = claimRunning(h.database, h.clock, queuedRun());
  const id = parkSave(h, first.run, "first-date");
  const corrected = endedRun(h, rerun(first.run));
  const { run, claim } = claimRunning(h.database, h.clock, queuedRun(corrected.envelope.itemId, 2));
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  await assert.rejects(h.execute(contextFor(run, claim)), refused(id));
  assert.deepEqual(h.world.events, []);
  assert.equal(checkEarlierSaves(h.database.authority, rerun(run)).state, "unresolved");
});

it("does not stop a person whose earlier run only shared a batch and document with an unclear save", async () => {
  const h = await harness();
  const batch = storedBatch(h, queuedRun());
  const saved = memberOf(batch, queuedRun());
  const other = memberOf(batch, queuedRun());
  for (const member of [saved, other]) assert.equal(h.database.authority.runs.enqueue(member).state, "inserted");
  storeMemberSave(h, saved, "another-person");
  assert.equal(checkEarlierSaves(h.database.authority, queuedRun(other.envelope.itemId, 2)).state, "clear");
  assert.equal(checkEarlierSaves(h.database.authority, queuedRun(saved.envelope.itemId, 2)).state, "unresolved");
});

it("refuses to delete a run that links an unclear save to an earlier run", async () => {
  const h = await harness();
  const first = endedRun(h, queuedRun());
  const middle = endedRerun(h, first);
  const unrelated = endedRun(h, queuedRun());
  const { run } = claimRunning(h.database, h.clock, rerun(middle));
  parkSave(h, run, "corrected-date");
  for (const linked of [middle, first]) {
    assert.deepEqual(deleteRun(h, linked), { state: "refused", refusal: { reason: "unresolved-write" } });
    assert.equal(h.database.authority.runs.get(linked.envelope.runId)?.version, linked.version);
  }
  assert.equal(deleteRun(h, unrelated).state, "deleted");
});

it("keeps the link through a source that was deleted before the save started", async () => {
  const h = await harness();
  const first = endedRun(h, queuedRun());
  const middle = endedRerun(h, first);
  assert.equal(deleteRun(h, first).state, "deleted");
  const id = parkedRestart(h, middle);
  assert.deepEqual(deleteRun(h, middle), { state: "refused", refusal: { reason: "unresolved-write" } });
  const { run, claim } = claimRunning(h.database, h.clock, queuedRun(first.envelope.itemId, 2));
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  await assert.rejects(h.execute(contextFor(run, claim)), refused(id));
  assert.deepEqual(h.world.events, []);
});

it("holds an I-9 Start for a retryable save on a deleted Rerun", async () => {
  const h = await harness();
  const first = endedRun(h, queuedRun());
  const middle = endedRun(h, rerun(first), run => settleAbsent(h, fenceSave(h, run, "deleted-save")));
  assert.equal(deleteRun(h, middle).state, "deleted");
  const check = checkEarlierSaves(h.database.authority, ordinaryStart(first), () => true);
  assert.ok(check.state === "unresolved" && check.save.status === "retryable");
  assert.equal(check.save.runId, middle.envelope.runId);
});

it.each(["Start", "Rerun"])("checks a parked I-9 save on a %s beyond a deleted Rerun and rejects damaged evidence", async path => {
  const h = await harness();
  const first = endedRun(h, queuedRun());
  const middle = endedRerun(h, first);
  assert.equal(deleteRun(h, middle).state, "deleted");
  const id = parkSave(h, claimRunning(h.database, h.clock, path === "Start" ? ordinaryStart(middle) : rerun(middle)).run, "live-save");
  const check = () => checkEarlierSaves(h.database.authority, rerun(first), () => true);
  const result = check();
  assert.ok(result.state === "unresolved" && result.save.status === "parked" && result.save.writeIntentId === id);
  using raw = new DatabaseSync(h.authorityPath);
  assert.equal(raw.prepare("UPDATE write_intents SET payload_json='{}' WHERE id=?").run(id).changes, 1);
  assert.throws(check, /Recorded save could not be read/u);
  assert.equal(checkEarlierSaves(h.database.authority, queuedRun(), () => true).state, "clear");
});

it.each([
  { start: "Retry", kept: "stored", next: retryOf },
  { start: "Rerun with a new date", kept: "stored", next: rerun },
  { start: "Retry", kept: "deleted", next: retryOf },
  { start: "Rerun with a new date", kept: "deleted", next: rerun },
  { start: "ordinary Start", kept: "deleted", next: ordinaryStart },
])("stops a $start of a $kept first run after the Rerun that linked it to the unclear save was deleted", async ({ kept, next }) => {
  const h = await harness();
  const first = endedRun(h, queuedRun());
  const middle = endedRerun(h, first);
  assert.equal(deleteRun(h, middle).state, "deleted");
  if (kept === "deleted") assert.equal(deleteRun(h, first).state, "deleted");
  const { deletedRuns, runs } = h.database.authority;
  assert.equal(deletedRuns.get(middle.envelope.runId)?.sourceRunId, first.envelope.runId);
  assert.ok(!("sourceRunId" in (deletedRuns.get(first.envelope.runId) ?? {})));
  assert.equal(runs.get(first.envelope.runId) === undefined, kept === "deleted");
  const id = parkedRestart(h, middle);
  const { run, claim } = claimRunning(h.database, h.clock, next(first));
  assert.notEqual(run.envelope.itemId, middle.envelope.itemId);
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  await assert.rejects(h.execute(contextFor(run, claim)), refused(id));
  assert.deepEqual(h.world.events, []);
});

it("stops a second Rerun of one source while its first Rerun has an unclear save", async () => {
  const h = await harness();
  const source = endedRun(h, queuedRun());
  const sibling = claimRunning(h.database, h.clock, rerun(source));
  const id = parkSave(h, sibling.run, "sibling-date");
  const { run, claim } = claimRunning(h.database, h.clock, rerun(source));
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  await assert.rejects(h.execute(contextFor(run, claim)), refused(id));
  assert.deepEqual(h.world.events, []);
});

it("stops the later of two Reruns that save at the same moment", async () => {
  const fences: (() => void)[] = [];
  const h = await harness({ onCapture: async boundary => {
    if (boundary === "before-submit") fences.splice(0).forEach(run => { run(); });
  } });
  const source = endedRun(h, queuedRun());
  h.admitWorker(2);
  const second = h.database.authority.workerSlots.list(source.envelope.workflow).find(slot => slot.poolIndex === 2);
  assert.ok(second);
  const sibling = claimRunning(h.database, h.clock, rerun(source), second.workerId);
  const { run, claim } = claimRunning(h.database, h.clock, rerun(source));
  let id = "";
  fences.push(() => { id = fenceSave(h, sibling.run, "sibling-date"); });
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  await assert.rejects(h.execute(contextFor(run, claim)), (error: unknown) => refused(id)(error));
  assert.ok(h.world.events.includes("prepare"));
  assert.ok(!h.world.events.some(event => event.startsWith("commit-click:")));
});

it("names a deleted run in the Rerun chain and asks for a new Start", async () => {
  const h = await harness();
  const first = endedRun(h, queuedRun());
  const second = endedRun(h, rerun(first));
  testRunService(h.database, h.clock).delete({ runId: first.envelope.runId, commandId: randomUUID(), expectedVersion: first.version });
  assert.equal(h.database.authority.runs.get(first.envelope.runId), undefined);
  const { run, claim } = claimRunning(h.database, h.clock, rerun(second));
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  await assert.rejects(h.execute(contextFor(run, claim)), (error: unknown) => {
    assert.ok(error instanceof TaskError, String(error));
    assert.equal(error.code, "EARLIER_RUN_DELETED");
    assert.match(error.message, /The earlier run was deleted\. Start a new run\./u);
    return true;
  });
  assert.deepEqual(h.world.events, []);
});

it("answers Not saved without filling the form while another run of the item has an unclear save", async () => {
  const h = await workers.roundTrip();
  assert.equal((await h.park()).outcomes[0]?.state, "parked-write");
  const own = workers.parkedIntent(h.database);
  const runId = randomUUID();
  h.enqueue(runId, 2);
  const other = h.database.authority.runs.get(runId);
  assert.ok(other);
  const otherId = parkSave(h, other, "other-save");
  const waiting = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(waiting);
  assert.equal(h.kernel.execute(workers.resolutionCommand("resolve-write-absent", { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: waiting.version,
    writeIntentId: own.writeIntentId, intentGeneration: own.generation }, {})).state, "applied");
  delete h.world.commitThrows;
  h.world.events.length = 0;
  h.world.probeResults.push(absentProbeEvidence(h.clock.now().toISOString()));
  assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
  assert.ok(!h.world.events.includes("prepare"));
  const held = workers.parkedIntent(h.database);
  assert.ok(held.status === "parked" && held.recheck === undefined);
  assert.equal(held.generation, own.generation);
  assert.equal(held.message, "An earlier run may already have saved this record, so nothing was saved again in the target system. Open the earlier run.");
  assert.equal(h.database.authority.writeIntents.get(otherId)?.status, "parked");
  const current = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(current);
  const shown = otherUnresolvedSave({ database: h.database, reader: testRunService(h.database, h.clock) }, current);
  assert.equal(shown?.run?.runId, runId);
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
