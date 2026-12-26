import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it, vi } from "vitest";
import * as build from "../../../../src/backend/runtime/build-id.js";
import { readCancelledAnswer, nextCancelledAnswer } from "../../../../src/backend/runtime/writes/cancelled-save-read.js";
import { buildRunDetail, buildRunSection } from "../../../../src/backend/runs/queries/run-detail.js";
import { cancelledAnswerAudit } from "../../../../src/backend/runs/commands/command-kernel.js";
import { cancelledSaveHistory } from "../../../../src/backend/runs/trust/cancelled-save-receipt.js";
import { createTrustRunReader } from "../../../../src/backend/runs/trust/canonical-reader.js";
import { createReceiptService } from "../../../../src/backend/runs/trust/receipt-service.js";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { FingerprintSchema, WorkerIdSchema } from "../../../../src/rules/identity/ids.js";
import { systemIdFactory } from "../../../../src/rules/identity/identifiers.js";
import { deriveIdempotencyKeyDigest, deriveWriteBindingProofDigest, WriteIntentRecordSchema } from "../../../../src/rules/write-safety/write-safety.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { buildGateParkSection } from "../../../../src/backend/runs/queries/run-detail/gate-park.js";
import type { RunDetailQueryDeps } from "../../../../src/backend/runs/queries/run-detail-types.js";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { syntheticDatabasePath } from "../../../support/helpers/synthetic-database-admission.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { attemptingIntentFixture } from "../../../support/helpers/backend/write-sequencer-intent.js";
import { releaseSeededWriteOwners } from "../../../support/helpers/timeline-write-fixture.js";
import { fenceWriteFixture } from "../../../support/helpers/write-fence-fixture.js";
import { absentProbeEvidence, WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { buildWriteFixtureRegistry, recordingLogger, writeFixtureSessionManager, writeFixtureSessions } from "../../../support/fixtures/write-sequencer-fixtures.js";
import { receiptWriteDescriptor as writeFixtureDescriptor, receiptWriteRun as writeFixtureQueuedRun } from "../../../support/fixtures/cancelled-save.js";
import { answerActivityId, answerEndId, cancelledSave, closeInterruptedAnswers, saveDigest } from "../../../../src/backend/storage/sqlite/cancelled-save.js";
import { cancelledAnswerWorkflows } from "../../../../src/backend/runs/commands/cancelled-save-demand.js";
import { localDatePart } from "../../../../src/rules/time/clock.js";
import { runDetailDecisions } from "../../../../src/backend/runs/decisions/decision-answer.js";
import { answerCancelledAbsent, cancelParkedSave } from "../../../support/helpers/backend/cancelled-save-harness.js";

const rebuildGate = vi.hoisted(() => ({ fail: (_runId: string): boolean => false }));
vi.mock("../../../../src/backend/runtime/writes/write-resolution-binding.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../src/backend/runtime/writes/write-resolution-binding.js")>();
  return {
    ...actual,
    rebuildCommitInput: (...args: Parameters<typeof actual.rebuildCommitInput>) => {
      if (rebuildGate.fail(args[3].run.envelope.runId)) {
        throw new actual.WriteCommitInputRebuildError("missing-evidence", "original-attempt-history");
      }
      return actual.rebuildCommitInput(...args);
    },
  };
});

const WRITE_FIXTURE_WORKFLOW_ID = writeFixtureDescriptor.id;
const WRITE_FIXTURE_WORKER_ID = "wiring-projection-worker-1";
const workers = createParkedWriteRoundTripTestWorld(writeFixtureQueuedRun);
const roundTrip = () => workers.roundTrip(writeFixtureDescriptor, undefined, writeFixtureDescriptor);
afterEach(async () => {
  rebuildGate.fail = () => false;
  await workers.cleanup();
});
type Harness = Awaited<ReturnType<typeof workers.roundTrip>>;

function cancel(h: Harness, runId: string) {
  const run = h.database.authority.runs.get(runId);
  assert.ok(run?.lifecycle.state === "parked-write");
  const result = h.kernel.execute({ family: "run", type: "cancel", source: "dashboard", requestedBy: "local-operator",
    requestedAt: WRITE_FIXTURE_NOW, commandId: randomUUID(), target: { runId, expectedVersion: run.version } });
  assert.equal(result.state, "applied");
  const ended = h.database.authority.runs.get(runId);
  assert.ok(ended?.lifecycle.state === "terminal" && ended.lifecycle.outcome === "cancelled");
  return ended;
}

function otherPark(h: Harness, source: RunRecord) {
  const runId = randomUUID();
  const queued = RunRecordSchema.parse(writeFixtureQueuedRun({ runId }));
  const value = { name: "10899999" };
  const run = RunRecordSchema.parse({ ...queued, input: { ...queued.input, raw: value, parsed: { ...queued.input.parsed, value } },
    envelope: { ...queued.envelope, attempt: 2, configFingerprint: source.envelope.configFingerprint, configSnapshotId: source.envelope.configSnapshotId } });
  assert.equal(h.database.authority.runs.enqueue(run).state, "inserted");
  const { intent, attempt } = attemptingIntentFixture(runId, { runAttempt: 2 });
  const key = value.name + "|fixture-termination";
  assert.equal(fenceWriteFixture(h.database, { attempt, intent: { ...intent, workflowId: WRITE_FIXTURE_WORKFLOW_ID, itemId: run.envelope.itemId,
    idempotencyKey: key, idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", key) } }).state, "fenced");
  releaseSeededWriteOwners(h.database, WRITE_FIXTURE_NOW);
  return cancel(h, runId);
}

function rename(h: Harness, run: RunRecord) {
  const runId = run.envelope.runId;
  const result = h.kernel.execute({ family: "run", type: "rename", source: "dashboard", requestedBy: "local-operator",
    requestedAt: WRITE_FIXTURE_NOW, commandId: randomUUID(), target: { runId, expectedVersion: run.version },
    payload: { displayName: "Renamed " + String(run.version) } });
  assert.equal(result.state, "applied");
  const renamed = h.database.authority.runs.get(runId);
  assert.ok(renamed && renamed.version === run.version + 1);
  return renamed;
}

async function answer(h: Harness, run: RunRecord, readFails = false, renameAt?: "before" | "after") {
  const { database, clock, scheduler, world } = h;
  const runId = run.envelope.runId;
  const [intent] = database.authority.writeIntents.listByRun(runId);
  assert.ok(intent?.status === "parked");
  const service = createReceiptService({ database, descriptors: [writeFixtureDescriptor], runReader: createTrustRunReader(database, clock) });
  const receipt = service.ensureReceipt(runId);
  const target = { runId, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation };
  const request = () => workers.resolutionCommand("resolve-write-absent", target, {});
  const command = request();
  assert.equal(h.kernel.execute(command).state, "applied");
  assert.equal(h.kernel.execute(request()).state, "rejected");
  const claimed = renameAt === "before" ? rename(h, run) : run;
  const pending = nextCancelledAnswer(database, WRITE_FIXTURE_WORKFLOW_ID, clock.now().toISOString());
  assert.ok(pending);
  const stores = buildWriteFixtureRegistry(world);
  const sessions = await writeFixtureSessionManager(writeFixtureSessions(world), stores, clock);
  const probe = absentProbeEvidence(clock.now().toISOString());
  world.probeResults.push(readFails ? new Error("Synthetic read failed") : { ...probe, evidence: { ...probe.evidence, idempotencyKeyDigest: intent.idempotencyKeyDigest } });
  const worker = { database, descriptor: writeFixtureDescriptor, workerId: WorkerIdSchema.parse(WRITE_FIXTURE_WORKER_ID), ids: systemIdFactory,
    assertCurrent: () => assert.ok(database.authority.workerSlots.get(WRITE_FIXTURE_WORKER_ID)), sessions, signal: new AbortController().signal,
    probe: { stores, sessions, clock, scheduler, taskDeadlineMs: 60_000, log: recordingLogger().log } };
  await readCancelledAnswer(worker, pending);
  await readCancelledAnswer(worker, pending);
  assert.equal(nextCancelledAnswer(database, WRITE_FIXTURE_WORKFLOW_ID, clock.now().toISOString()), undefined);
  assert.equal(database.authority.writeIntents.get(intent.writeIntentId)?.status, readFails ? "parked" : "retryable");
  const final = renameAt === "after" ? rename(h, claimed) : claimed;
  assert.deepEqual(database.authority.runs.get(runId), final);
  if (renameAt !== undefined) {
    assert.equal(cancelledSaveHistory(database.authority, final, cancelledAnswerAudit)?.after.status, "retryable");
    assert.ok(runDetailDecisions({ canonical: { database, reader: createTrustRunReader(database, clock), descriptors: { resolve: () => writeFixtureDescriptor } },
      operatorName: () => "Operator", cancelledAnswerAudit }, final, true, undefined).settledSaveDecisions?.length === 1);
  }
  assert.deepEqual(service.ensureReceipt(runId), receipt);
  return receipt;
}

it("refuses both answers for two cancelled saves from an earlier build and keeps both holds", async () => {
  const h = await roundTrip();
  await h.park();
  const a = cancel(h, WRITE_FIXTURE_RUN_ID);
  const b = otherPark(h, a);
  const held = h.database.authority.writeIntents.listUnresolved();
  assert.equal(held.length, 2);
  const replacement = vi.spyOn(build, "currentBuildId").mockReturnValue(FingerprintSchema.parse("b".repeat(64)));
  try {
    for (const run of [a, b]) {
      const runId = run.envelope.runId;
      const intent = held.find(row => row.runId === runId);
      assert.ok(intent?.status === "parked");
      const target = { runId, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation };
      for (const type of ["resolve-write-absent", "recheck-write"] as const) {
        const result = h.kernel.execute(workers.resolutionCommand(type, target, {}));
        assert.ok(result.state === "rejected" && result.code === "policy-refused");
        assert.equal(result.message, "This save belongs to an earlier Relay build.");
      }
      assert.deepEqual(h.database.authority.runs.get(runId), run);
    }
    assert.deepEqual(h.database.authority.writeIntents.listUnresolved(), held);
    assert.equal(nextCancelledAnswer(h.database, WRITE_FIXTURE_WORKFLOW_ID, h.clock.now().toISOString()), undefined);
  } finally {
    replacement.mockRestore();
  }
});

it.each([true, false])("settles two cancelled saves independently with the first run answered first = %s", async first => {
  const h = await roundTrip();
  await h.park();
  const a = cancel(h, WRITE_FIXTURE_RUN_ID);
  const b = otherPark(h, a);
  const [one, two] = first ? [a, b] : [b, a];
  h.world.events.length = 0;
  delete h.world.commitThrows;
  await answer(h, one);
  h.enqueue(randomUUID(), 3);
  const blocked = await h.resume();
  assert.equal(blocked.outcomes[0]?.state, "failed");
  assert.ok(!h.world.events.includes("prepare"));
  assert.ok(!h.world.events.includes("commit"));
  assert.equal(h.database.authority.writeIntents.listByRun(two.envelope.runId)[0]?.status, "parked");
  await answer(h, two);
  assert.deepEqual(h.database.authority.writeIntents.listUnresolved(), []);
  assert.ok(!h.world.events.includes("commit"));
});

it("keeps a failed read parked and authenticates the receipt across a later generation", async () => {
  const h = await roundTrip();
  await h.park();
  const run = cancel(h, WRITE_FIXTURE_RUN_ID);
  await answer(h, run, true);
  const receipt = await answer(h, run);
  const runId = randomUUID();
  h.enqueue(runId, 2);
  h.world.probeResults.push(absentProbeEvidence(h.clock.now().toISOString()));
  assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
  assert.equal(workers.parkedIntent(h.database).generation, 2);
  const { database } = h.restart();
  const service = createReceiptService({ database, descriptors: [writeFixtureDescriptor], runReader: createTrustRunReader(database, h.clock) });
  assert.deepEqual(service.ensureReceipt(WRITE_FIXTURE_RUN_ID), receipt);
  const { authority } = database;
  const { writeAttempts, evidenceReceipts } = authority;
  assert.throws(() => cancelledSaveHistory({ ...authority, writeAttempts: {
    ...writeAttempts, listByIntent: id => writeAttempts.listByIntent(id).slice(1),
  } }, run, cancelledAnswerAudit), /cancelled-save-attempt-chain-mismatch/u);
  assert.throws(() => cancelledSaveHistory({ ...authority, evidenceReceipts: {
    ...evidenceReceipts, findByRun: () => undefined,
  } }, run, cancelledAnswerAudit), /cancelled-save-original-mismatch/u);
});

it.each(["before", "after"] as const)("keeps Logs and the receipt readable when renamed %s settlement", async when => {
  const h = await roundTrip();
  await h.park();
  const run = cancel(h, WRITE_FIXTURE_RUN_ID);
  const clicks = h.world.events.filter(event => event.startsWith("commit-click:"));
  await answer(h, run, false, when);
  assert.deepEqual(h.world.events.filter(event => event.startsWith("commit-click:")), clicks);
});

it("allows another answer after a worker exits during a read and settles only once", async () => {
  const h = await roundTrip();
  await h.park();
  const run = cancel(h, WRITE_FIXTURE_RUN_ID);
  const { database, clock } = h;
  const { authority } = database;
  const { runId, workflow, attempt, traceId } = run.envelope;
  const intent = workers.parkedIntent(database);
  assert.ok(intent.status === "parked");
  createReceiptService({ database, descriptors: [writeFixtureDescriptor], runReader: createTrustRunReader(database, clock) }).ensureReceipt(runId);
  const target = { runId, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation };
  const command = workers.resolutionCommand("resolve-write-absent", target, {});
  assert.equal(h.kernel.execute(command).state, "applied");
  const now = clock.now().toISOString();
  const pending = nextCancelledAnswer(database, workflow, now);
  assert.ok(pending);
  const activityId = answerActivityId(command.commandId);
  authority.timelineEvents.append({
    schemaVersion: 1, eventId: activityId, workflow, scope: { kind: "run", runId }, occurredAt: now, recordedAt: now,
    retentionDate: localDatePart(clock.now()), source: { kind: "native" },
    payload: { kind: "recovery-activity-started", operation: "parked-write-check", activityId, runId, workflow, attempt, traceId,
      nodeId: pending.recheck.nodeId, writeIntentId: intent.writeIntentId, generation: intent.generation, writeAttemptId: intent.currentAttemptId,
      openedAt: now, cancelledSave: { commandId: command.commandId, auditId: pending.audit.auditId, runVersion: run.version,
        workerId: WorkerIdSchema.parse(WRITE_FIXTURE_WORKER_ID), nonce: randomUUID(), auditDigest: saveDigest(pending.audit) } },
  });
  closeInterruptedAnswers(authority, now, "another-worker");
  assert.equal(authority.timelineEvents.get(answerEndId(command.commandId)), undefined);
  closeInterruptedAnswers(authority, now, WRITE_FIXTURE_WORKER_ID);
  await answer(h, run);
  const ended = authority.timelineEvents.page({ runId, after: 0, limit: 1000 }).filter(event =>
    event.payload.kind === "recovery-activity-ended" && event.payload.settlement !== undefined);
  assert.equal(ended.length, 1);
  assert.notEqual(ended[0]?.eventId, answerEndId(command.commandId));
});

function seedSecondParkedSave(h: Harness, run: RunRecord) {
  const original = workers.parkedIntent(h.database);
  assert.ok(original.status === "parked");
  const writeIntentId = randomUUID();
  const writeAttemptId = randomUUID();
  const key = original.idempotencyKey + "|second";
  const bindingProof = { ...original.bindingProof, proofId: randomUUID() };
  const idempotencyKeyDigest = deriveIdempotencyKeyDigest(original.system, key);
  const bindingProofDigest = deriveWriteBindingProofDigest(bindingProof);
  const intent = {
    ...original, writeIntentId, currentAttemptId: writeAttemptId, idempotencyKey: key,
    idempotencyKeyDigest, bindingProof, bindingProofDigest,
  };
  WriteIntentRecordSchema.parse(intent);
  const prior = h.database.authority.writeAttempts.get(original.currentAttemptId);
  assert.ok(prior);
  const attempt = { ...prior, writeAttemptId, writeIntentId, bindingProof, bindingProofDigest };
  const raw = new DatabaseSync(syntheticDatabasePath(h.database));
  raw.prepare(`INSERT INTO write_intents (id, system, idempotency_key, idempotency_key_digest, status,
    generation, run_id, payload_json, publication_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`)
    .run(writeIntentId, original.system, key, idempotencyKeyDigest, "parked",
      original.generation, original.runId, canonicalJsonStringify(intent), original.createdAt, original.updatedAt);
  raw.prepare(`INSERT INTO write_attempts (id, intent_id, generation, run_id, payload_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(writeAttemptId, writeIntentId, original.generation, original.runId,
    canonicalJsonStringify(attempt), prior.recordedAt);
  raw.close();
  assert.ok(original.status === "parked");
  h.database.authority.timelineEvents.append({
    schemaVersion: 1, eventId: randomUUID(), workflow: run.envelope.workflow, scope: { kind: "run", runId: run.envelope.runId },
    occurredAt: original.updatedAt, recordedAt: original.updatedAt, retentionDate: localDatePart(h.clock.now()), source: { kind: "native" },
    payload: { kind: "write-parked", workflow: run.envelope.workflow, runId: run.envelope.runId, attempt: run.envelope.attempt,
      traceId: run.envelope.traceId, nodeId: "submit-write", writeIntentId, generation: original.generation },
  });
}

it("opens Logs and names the refusal when a cancelled run has two parked saves", async () => {
  const h = await roundTrip();
  await h.park();
  const run = cancel(h, WRITE_FIXTURE_RUN_ID);
  seedSecondParkedSave(h, run);
  assert.equal(cancelledSave(h.database.authority, run), undefined);
  const reader = createTrustRunReader(h.database, h.clock);
  const descriptors = { resolve: (workflowId: string) => workflowId === writeFixtureDescriptor.id ? writeFixtureDescriptor : undefined };
  const projection = createOperatorProjection({
    database: h.database, stateRoot: h.profile.stateRoot, clock: h.clock, appVersion: "0.1.0",
    descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(h.database.authority),
    descriptors, reader,
  });
  const deps: RunDetailQueryDeps = {
    runReader: reader,
    timeline: h.database.authority.timelineEvents,
    stateRoot: h.profile.stateRoot,
    projection,
    authority: {
      getRun: id => h.database.authority.runs.get(id),
      getWriteIntent: id => h.database.authority.writeIntents.get(id),
      latestCheckpoint: () => undefined,
      listCheckpoints: () => [],
      listGateResults: () => [],
    },
    descriptors,
    canonical: { reader, database: h.database, descriptors },
  };
  const section = buildGateParkSection(deps, run.envelope.runId, "parked-write");
  assert.ok(section.section === "parked-write");
  assert.equal(section.payload.parkedMessage, "More than one save is unclear.");
  assert.deepEqual(section.payload.actions, []);
  assert.ok(section.payload.native);
  const intent = workers.parkedIntent(h.database);
  const target = { runId: run.envelope.runId, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation };
  const refused = h.kernel.execute(workers.resolutionCommand("resolve-write-absent", target, {}));
  assert.equal(refused.state, "rejected");
  assert.equal(h.database.authority.writeIntents.listByRun(run.envelope.runId).filter(row => row.status === "parked").length, 2);
});

function parkedOf(h: Harness, run: RunRecord) {
  const intent = h.database.authority.writeIntents.listByRun(run.envelope.runId)[0];
  assert.ok(intent?.status === "parked");
  return intent;
}

async function workerOf(h: Harness) {
  const stores = buildWriteFixtureRegistry(h.world);
  const sessions = await writeFixtureSessionManager(writeFixtureSessions(h.world), stores, h.clock);
  return { database: h.database, descriptor: writeFixtureDescriptor, workerId: WorkerIdSchema.parse(WRITE_FIXTURE_WORKER_ID),
    ids: systemIdFactory, assertCurrent: () => assert.ok(h.database.authority.workerSlots.get(WRITE_FIXTURE_WORKER_ID)), sessions,
    signal: new AbortController().signal, probe: { stores, sessions, clock: h.clock, scheduler: h.scheduler, taskDeadlineMs: 60_000, log: recordingLogger().log } };
}

function logsQuestion(h: Harness, run: RunRecord) {
  const section = buildGateParkSection(detailDeps(h), run.envelope.runId, "parked-write");
  assert.ok(section.section === "parked-write");
  return section.payload.decision;
}

it("ends a cancelled-save answer that cannot be rebuilt and accepts a new answer", async () => {
  const h = await roundTrip();
  await h.park();
  const run = cancelParkedSave(h, WRITE_FIXTURE_RUN_ID);
  const { intent, command } = answerCancelledAbsent(h, run, workers.resolutionCommand);
  assert.equal(logsQuestion(h, run)?.answer?.optionId, "not-saved");
  assert.deepEqual(cancelledAnswerWorkflows(h.database.authority, h.clock.now().toISOString()), [WRITE_FIXTURE_WORKFLOW_ID]);
  const pending = nextCancelledAnswer(h.database, WRITE_FIXTURE_WORKFLOW_ID, h.clock.now().toISOString());
  assert.ok(pending);
  const worker = await workerOf(h);
  rebuildGate.fail = runId => runId === run.envelope.runId;
  await readCancelledAnswer(worker, pending);
  assert.ok(h.database.authority.timelineEvents.get(answerActivityId(command.commandId)));
  assert.ok(h.database.authority.timelineEvents.get(answerEndId(command.commandId)));
  assert.equal(h.database.authority.writeIntents.get(intent.writeIntentId)?.status, "parked");
  assert.equal(nextCancelledAnswer(h.database, WRITE_FIXTURE_WORKFLOW_ID, h.clock.now().toISOString()), undefined);
  assert.equal(logsQuestion(h, run)?.answer, undefined);
  assert.ok((logsQuestion(h, run)?.options.length ?? 0) > 0);
  assert.deepEqual(cancelledAnswerWorkflows(h.database.authority, h.clock.now().toISOString()), []);
  assert.equal(h.world.events.filter(event => event.startsWith("commit-click:")).length, 0);
  rebuildGate.fail = () => false;
  const again = answerCancelledAbsent(h, run, workers.resolutionCommand);
  const probe = absentProbeEvidence(h.clock.now().toISOString());
  h.world.probeResults.push({ ...probe, evidence: { ...probe.evidence, idempotencyKeyDigest: intent.idempotencyKeyDigest } });
  const next = nextCancelledAnswer(h.database, WRITE_FIXTURE_WORKFLOW_ID, h.clock.now().toISOString());
  assert.equal(next?.command.commandId, again.command.commandId);
  assert.ok(next);
  await readCancelledAnswer(worker, next);
  assert.equal(h.database.authority.writeIntents.get(intent.writeIntentId)?.status, "retryable");
  assert.equal(nextCancelledAnswer(h.database, WRITE_FIXTURE_WORKFLOW_ID, h.clock.now().toISOString()), undefined);
  assert.equal(h.world.events.filter(event => event.startsWith("commit-click:")).length, 0);
});

async function readUntilIdle(h: Harness, worker: Awaited<ReturnType<typeof workerOf>>, laterRunId: string, laterDigest: string) {
  let pending = nextCancelledAnswer(h.database, WRITE_FIXTURE_WORKFLOW_ID, h.clock.now().toISOString());
  while (pending !== undefined) {
    if (pending.run.envelope.runId === laterRunId) {
      const probe = absentProbeEvidence(h.clock.now().toISOString());
      h.world.probeResults.push({ ...probe, evidence: { ...probe.evidence, idempotencyKeyDigest: laterDigest } });
    }
    await readCancelledAnswer(worker, pending);
    pending = nextCancelledAnswer(h.database, WRITE_FIXTURE_WORKFLOW_ID, h.clock.now().toISOString());
  }
}

it("reads the next cancelled run after an answer that cannot be rebuilt", async () => {
  const h = await roundTrip();
  await h.park();
  const first = cancelParkedSave(h, WRITE_FIXTURE_RUN_ID);
  const second = otherPark(h, first);
  answerCancelledAbsent(h, first, workers.resolutionCommand);
  const later = answerCancelledAbsent(h, second, workers.resolutionCommand);
  const worker = await workerOf(h);
  rebuildGate.fail = runId => runId === first.envelope.runId;
  await readUntilIdle(h, worker, second.envelope.runId, later.intent.idempotencyKeyDigest);
  rebuildGate.fail = () => false;
  assert.equal(h.database.authority.writeIntents.get(parkedOf(h, first).writeIntentId)?.status, "parked");
  assert.equal(h.database.authority.writeIntents.get(later.intent.writeIntentId)?.status, "retryable");
  assert.equal(logsQuestion(h, first)?.answer, undefined);
  assert.ok((logsQuestion(h, first)?.options.length ?? 0) > 0);
  assert.equal(nextCancelledAnswer(h.database, WRITE_FIXTURE_WORKFLOW_ID, h.clock.now().toISOString()), undefined);
  assert.deepEqual(cancelledAnswerWorkflows(h.database.authority, h.clock.now().toISOString()), []);
  assert.equal(h.world.events.filter(event => event.startsWith("commit-click:")).length, 0);
});

function detailDeps(h: Harness): RunDetailQueryDeps {
  const reader = createTrustRunReader(h.database, h.clock);
  const descriptors = { resolve: (workflowId: string) => workflowId === writeFixtureDescriptor.id ? writeFixtureDescriptor : undefined };
  const projection = createOperatorProjection({
    database: h.database, stateRoot: h.profile.stateRoot, clock: h.clock, appVersion: "0.1.0",
    descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(h.database.authority),
    descriptors, reader,
  });
  projection.ingestFromTimeline();
  return {
    runReader: reader,
    timeline: h.database.authority.timelineEvents,
    stateRoot: h.profile.stateRoot,
    projection,
    clock: h.clock,
    cancelledAnswerAudit,
    operatorName: () => "Operator",
    authority: {
      getRun: id => h.database.authority.runs.get(id),
      getWriteIntent: id => h.database.authority.writeIntents.get(id),
      latestCheckpoint: () => undefined,
      listCheckpoints: () => [],
      listGateResults: () => [],
    },
    descriptors,
    canonical: { reader, database: h.database, descriptors },
  };
}

it("opens the cancelled run Logs after a later run took over the save and was deleted", async () => {
  const h = await roundTrip();
  await h.park();
  const run = cancel(h, WRITE_FIXTURE_RUN_ID);
  await answer(h, run);
  delete h.world.commitThrows;
  const laterId = randomUUID();
  h.enqueue(laterId, 2);
  const held = workers.parkedIntent(h.database);
  const probe = absentProbeEvidence(h.clock.now().toISOString());
  h.world.probeResults.push({ ...probe, evidence: { ...probe.evidence, idempotencyKeyDigest: held.idempotencyKeyDigest } });
  assert.equal((await h.resume()).outcomes[0]?.state, "done");
  const later = h.database.authority.runs.get(laterId);
  assert.ok(later);
  assert.equal(later.lifecycle.state, "terminal");
  const deleted = h.kernel.execute({ family: "run", type: "delete", source: "dashboard", requestedBy: "local-operator",
    requestedAt: WRITE_FIXTURE_NOW, commandId: randomUUID(), target: { runId: laterId, expectedVersion: later.version } });
  assert.equal(deleted.state, "applied");
  assert.equal(h.database.authority.runs.get(laterId), undefined);
  assert.deepEqual(h.database.authority.runs.get(run.envelope.runId)?.lifecycle, run.lifecycle);
  const deps = detailDeps(h);
  const detail = buildRunDetail(deps, run.envelope.runId);
  assert.ok(detail.availableSections.includes("logs"));
  assert.equal(buildRunSection(deps, run.envelope.runId, "logs").section, "logs");
  assert.equal(cancelledSaveHistory(h.database.authority, run, cancelledAnswerAudit)?.after.status, "retryable");
});
