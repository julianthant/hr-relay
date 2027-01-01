import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, it } from "vitest";
import { nextCancelledAnswer, readCancelledAnswer } from "../../../../src/backend/runtime/writes/cancelled-save-read.js";
import { cancelledAnswerAudit } from "../../../../src/backend/runs/commands/command-kernel.js";
import { runDetailDecisions } from "../../../../src/backend/runs/decisions/decision-answer.js";
import { createTrustRunReader } from "../../../../src/backend/runs/trust/canonical-reader.js";
import { WorkerIdSchema } from "../../../../src/rules/identity/ids.js";
import { systemIdFactory } from "../../../../src/rules/identity/identifiers.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { childWriteRecoveryFixture } from "../../../support/helpers/backend/child-write-recovery-fixture.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";
import { testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { absentProbeEvidence } from "../../../support/fixtures/write-sequencer-contracts.js";
import { receiptWriteDescriptor as writeFixtureDescriptor } from "../../../support/fixtures/cancelled-save.js";
import { buildWriteFixtureRegistry, recordingLogger, writeFixtureSessionManager, writeFixtureSessions } from "../../../support/fixtures/write-sequencer-fixtures.js";
import { receiptChildWriteRecoveryRoot as root } from "../../../support/fixtures/child-execution-write-workflow.js";
import { ManualScheduler } from "../../../support/helpers/phase1f-executor-harness.js";

const profiles = createProfileFixtureSet();
afterAll(() => profiles.close());
const world = createRunExecutorTestWorld(profiles.create);
afterEach(world.cleanup);

type Fixture = Awaited<ReturnType<typeof childWriteRecoveryFixture>>;
type Answer = "saved" | "not-saved";

async function parkUnknownChild(f: Fixture) {
  f.driver.probeResults.push(absentProbeEvidence(f.clock.now().toISOString()));
  f.driver.commitThrows = new Error("synthetic commit failed after the actual write fence");
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "yielded-delegation");
  const child = await f.execution.step(f.run, world.SIGNAL);
  assert.equal(child.outcome.state, "parked-write");
  const parked = f.database.authority.runs.get(child.run.envelope.runId);
  assert.ok(parked?.lifecycle.state === "parked-write");
  const intent = f.database.authority.writeIntents.get(parked.lifecycle.writeIntentId);
  assert.ok(intent?.status === "parked");
  if (intent.status !== "parked") throw new Error("child-write-intent-not-parked");
  return { parked, intent };
}

function cancelChild(f: Fixture, parked: NonNullable<ReturnType<Fixture["database"]["authority"]["runs"]["get"]>>) {
  const live = f.database.authority.runs.get(parked.envelope.runId);
  assert.ok(live);
  const result = f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "cancel", source: "dashboard",
    requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(),
    target: { runId: live.envelope.runId, expectedVersion: live.version } });
  assert.equal(result.state, "applied");
  const cancelled = f.database.authority.runs.get(live.envelope.runId);
  assert.ok(cancelled?.lifecycle.state === "terminal" && cancelled.lifecycle.outcome === "cancelled");
  return cancelled;
}

function answerChild(f: Fixture, cancelled: NonNullable<ReturnType<Fixture["database"]["authority"]["runs"]["get"]>>,
  intent: Extract<NonNullable<ReturnType<Fixture["database"]["authority"]["writeIntents"]["get"]>>, { status: "parked" }>, answer: Answer) {
  const target = { runId: cancelled.envelope.runId, expectedVersion: cancelled.version, writeIntentId: intent.writeIntentId,
    intentGeneration: intent.generation, writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest };
  const payload = answer === "saved"
    ? { occurrenceKeyDigest: intent.idempotencyKeyDigest, operatorConfirmedSaved: true }
    : { occurrenceKeyDigest: intent.idempotencyKeyDigest };
  const commandId = randomUUID();
  const result = f.execution.kernel.execute({ commandId, family: "run",
    type: answer === "saved" ? "recheck-write" : "resolve-write-absent", source: "dashboard",
    requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(), target, payload });
  assert.equal(result.state, "applied");
  return commandId;
}

function childDescriptor(workflow: string) {
  if (workflow === writeFixtureDescriptor.id) return writeFixtureDescriptor;
  if (workflow === root.descriptor.id) return root.descriptor;
  return undefined;
}

async function settleOnParent(f: Fixture, answer: Answer) {
  const now = f.clock.now().toISOString();
  assert.equal(nextCancelledAnswer(f.database, writeFixtureDescriptor.id, now), undefined);
  const pending = nextCancelledAnswer(f.database, root.descriptor.id, now);
  assert.ok(pending);
  const descriptor = childDescriptor(pending.run.envelope.workflow);
  assert.ok(descriptor);
  assert.equal(descriptor.id, writeFixtureDescriptor.id);
  const stores = buildWriteFixtureRegistry(f.driver);
  const sessions = await writeFixtureSessionManager(writeFixtureSessions(f.driver), stores, f.clock);
  if (answer === "saved") f.driver.probeResults.push({ state: "present", proof: { transactionId: "T123456" } });
  else {
    const probe = absentProbeEvidence(now);
    f.driver.probeResults.push({ ...probe, evidence: { ...probe.evidence, idempotencyKeyDigest: pending.intent.idempotencyKeyDigest } });
  }
  const owner = testWorkerLifetime(f.database, f.run.envelope.workflow, 1);
  const worker = { database: f.database, descriptor, workerId: WorkerIdSchema.parse(owner.workerId),
    ids: systemIdFactory, assertCurrent: () => assert.ok(f.database.authority.workerSlots.get(owner.workerId)), sessions,
    signal: new AbortController().signal,
    probe: { stores, sessions, clock: f.clock, scheduler: new ManualScheduler(f.clock), taskDeadlineMs: 60_000, log: recordingLogger().log } };
  await readCancelledAnswer(worker, pending);
  await readCancelledAnswer(worker, pending);
  assert.equal(nextCancelledAnswer(f.database, root.descriptor.id, f.clock.now().toISOString()), undefined);
}

it.each([
  { answer: "saved" as const, status: "committed" as const },
  { answer: "not-saved" as const, status: "retryable" as const },
])("settles a cancelled child save as $answer on the parent worker", async ({ answer, status }) => {
  const f = await childWriteRecoveryFixture(world, "receipt");
  const held = await parkUnknownChild(f);
  const cancelled = cancelChild(f, held.parked);
  const parentBefore = f.database.authority.runs.get(f.run.envelope.runId);
  assert.ok(parentBefore);
  const clicks = f.driver.events.filter(event => event.startsWith("commit-click:"));
  const commandId = answerChild(f, cancelled, held.intent, answer);
  const deps = {
    canonical: { database: f.database, reader: createTrustRunReader(f.database, f.clock), descriptors: { resolve: f.resolve } },
    operatorName: () => "Operator", cancelledAnswerAudit,
  };
  assert.equal(runDetailDecisions(deps, cancelled, true, undefined).cancelledSaveSettlement, undefined);
  await settleOnParent(f, answer);
  const detail = runDetailDecisions(deps, cancelled, true, undefined);
  assert.deepEqual(detail.cancelledSaveSettlement, {
    runId: cancelled.envelope.runId, commandId, requestedBy: "local-operator",
    writeAttemptId: held.intent.currentAttemptId, optionId: answer,
  });
  assert.equal(detail.settledSaveDecisions?.[0]?.decision.answer?.optionId, answer);
  assert.throws(() => runDetailDecisions({ ...deps, cancelledAnswerAudit: () => undefined }, cancelled, true, undefined),
    /cancelled-save-receipt-mismatch/u);
  assert.equal(f.database.authority.writeIntents.get(held.intent.writeIntentId)?.status, status);
  assert.deepEqual(f.database.authority.runs.get(cancelled.envelope.runId)?.lifecycle, cancelled.lifecycle);
  const parent = f.database.authority.runs.get(f.run.envelope.runId);
  assert.ok(parent);
  assert.equal(parent.envelope.runId, parentBefore.envelope.runId);
  assert.equal(parent.envelope.attempt, parentBefore.envelope.attempt);
  assert.deepEqual(parent.lifecycle, parentBefore.lifecycle);
  assert.equal(f.database.authority.runs.listChildren(f.run.envelope.runId).length, 1);
  assert.equal(f.driver.events.filter(event => event === "prepare").length, 1);
  assert.deepEqual(f.driver.events.filter(event => event.startsWith("commit-click:")), clicks);
});
