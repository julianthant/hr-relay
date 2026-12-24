import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { repeatEvidenceDigest } from "../../../../src/models/run/rerun.js";
import { ucpathTerminationIdempotencyKey } from "../../../../src/models/systems/ucpath/create-termination.js";
import { ucpathHireKey, UcpathHireQuerySchema } from "../../../../src/models/ui/ucpath-hire.js";
import { UcpathTerminationTargetSchema } from "../../../../src/models/ui/ucpath-smart-hr-termination.js";
import { OnboardingReadHirePlan } from "../../../../src/models/workflows/onboarding/read-hire-plan.js";
import { deriveIdempotencyKeyDigest } from "../../../../src/rules/write-safety/write-safety.js";
import { TaskError } from "../../../../src/workflow-kit/errors.js";
import { UUID_5 } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { absentProbeEvidence, WRITE_FIXTURE_NODE_ID, WRITE_FIXTURE_NOW } from "../../../support/fixtures/write-sequencer-contracts.js";
import { writeFixtureQueuedRun } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { createWriteSequencerTestWorld } from "../../../support/helpers/backend/write-sequencer-world.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";
import { releaseSeededWriteOwners } from "../../../support/helpers/timeline-write-fixture.js";
import { fenceWriteFixture } from "../../../support/helpers/write-fence-fixture.js";

const { harness, claimRunning, contextFor, attemptingIntentFixture, cleanup, intentByKey } = createWriteSequencerTestWorld();
afterEach(cleanup);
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

function keyed(context: ReturnType<typeof contextFor>, key: string) {
  const { commit } = context.node;
  const { writeSafety } = commit.uses;
  const idempotency = { ...writeSafety.idempotency, key: () => key };
  const uses = { ...commit.uses, writeSafety: { ...writeSafety, idempotency } };
  return { ...context, node: { ...context.node, commit: { ...commit, uses } } };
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
  const h = await harness();
  const id = fence(h, key("06/11/2026"));
  releaseSeededWriteOwners(h.database, WRITE_FIXTURE_NOW);
  assert.equal(h.database.authority.writeIntents.get(id)?.status, "parked");
  const { run, claim } = claimRunning(h.database, h.clock, writeFixtureQueuedRun({ itemId: UUID_5, dryRun }));
  const context = keyed(contextFor(run, claim, undefined, dryRun), key("06/12/2026"));
  assert.notEqual(key("06/11/2026"), key("06/12/2026"));
  await assert.rejects((dryRun ? h.executeDryRun : h.execute)(context), refused(id));
  assert.deepEqual(h.world.events, []);
  assert.deepEqual(h.database.authority.writeIntents.listByRun(run.envelope.runId), []);
});

it("blocks a changed item through two Reruns after reopening the database", async () => {
  const h = await harness();
  const id = fence(h, hire("06/11/2026"));
  releaseSeededWriteOwners(h.database, WRITE_FIXTURE_NOW);
  const first = h.database.authority.runs.get(UUID_5);
  assert.ok(first);
  const second = claimRunning(h.database, h.clock, rerun(first));
  const ended = h.database.authority.runs.transition({ runId: second.run.envelope.runId, expectedVersion: second.run.version,
    claim: second.claim, now: WRITE_FIXTURE_NOW, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: WRITE_FIXTURE_NOW } });
  assert.ok(ended.state === "applied");
  const third = claimRunning(h.database, h.clock, rerun(ended.run));
  const reopened = AuthorityDatabase.open({ path: h.authorityPath, busyTimeoutMs: 250, migrationOwner: "earlier-save-reopen" }, { clock: h.clock });
  try {
    const restarted = await harness({ authority: () => reopened });
    await assert.rejects(restarted.execute(keyed(contextFor(third.run, third.claim), hire("06/12/2026"))), refused(id));
    assert.deepEqual(restarted.world.events, []);
  } finally {
    reopened.close();
  }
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
  await assert.rejects(h.execute(context), refused(id));
  assert.deepEqual(h.world.events, []);
  h.database.authority.writeIntents.settleRetryable({ writeIntentId: id, generation: 1, expectedVersion: 1, now: WRITE_FIXTURE_NOW,
    settlement: { state: "operator-confirmed-absent", writeIntentId: id, generation: 1, operator: "local-operator", confirmedAt: WRITE_FIXTURE_NOW } });
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  await h.execute(context);
  assert.equal(intentByKey(h.database)?.status, "committed");
  assert.equal(h.world.events.filter(event => event.startsWith("commit-click:")).length, 1);
});
