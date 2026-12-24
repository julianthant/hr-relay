import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, it } from "vitest";
import { composeWorkerPool } from "../../../../src/backend/app/composition/dashboard/worker-process.js";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { cancelledAnswerAudit } from "../../../../src/backend/runs/commands/command-kernel.js";
import { createRunWorkerCapacity } from "../../../../src/backend/runs/commands/run-worker-capacity.js";
import { createTrustRunReader } from "../../../../src/backend/runs/trust/canonical-reader.js";
import { createReceiptService } from "../../../../src/backend/runs/trust/receipt-service.js";
import { buildGateParkSection } from "../../../../src/backend/runs/queries/run-detail/gate-park.js";
import type { RunDetailQueryDeps } from "../../../../src/backend/runs/queries/run-detail-types.js";
import { nextCancelledAnswer, readCancelledAnswer } from "../../../../src/backend/runtime/writes/cancelled-save-read.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { FingerprintSchema, WorkerIdSchema } from "../../../../src/rules/identity/ids.js";
import { systemIdFactory } from "../../../../src/rules/identity/identifiers.js";
import { WORKER_REQUEST_DEADLINE_MS } from "../../../../src/models/run/worker-control.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { scriptedWorkerSpawner, type ScriptedWorkerChild } from "../../../support/helpers/backend/fake-worker-port.js";
import { ManualScheduler } from "../../../support/helpers/phase1f-executor-harness.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { absentProbeEvidence, WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { buildWriteFixtureRegistry, recordingLogger, writeFixtureSessionManager, writeFixtureSessions } from "../../../support/fixtures/write-sequencer-fixtures.js";
import { receiptWriteDescriptor as writeFixtureDescriptor, receiptWriteRun as writeFixtureQueuedRun } from "../../../support/fixtures/cancelled-save.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";

const workersWorld = createParkedWriteRoundTripTestWorld(writeFixtureQueuedRun);
const roundTrip = () => workersWorld.roundTrip(writeFixtureDescriptor, undefined, writeFixtureDescriptor);
afterEach(workersWorld.cleanup);
type Harness = Awaited<ReturnType<typeof workersWorld.roundTrip>>;

function cancel(h: Harness, runId: string) {
  const run = h.database.authority.runs.get(runId);
  assert.ok(run?.lifecycle.state === "parked-write");
  const result = h.kernel.execute({ family: "run", type: "cancel", source: "dashboard", requestedBy: "local-operator",
    requestedAt: h.clock.now().toISOString(), commandId: randomUUID(), target: { runId, expectedVersion: run.version } });
  assert.equal(result.state, "applied");
  const ended = h.database.authority.runs.get(runId);
  assert.ok(ended?.lifecycle.state === "terminal" && ended.lifecycle.outcome === "cancelled");
  return ended;
}

function capacityOf(h: Harness) {
  return createRunWorkerCapacity({ kernel: h.kernel, authority: h.database.authority, clock: h.clock,
    nextRosterSize: () => 1, ensureRunning: async () => undefined, own: work => { void work; },
    reportDetachedFailure: error => { throw error; }, startupPendingChanged: () => undefined });
}

function processDemand(h: Harness, database = h.database) {
  const children: ScriptedWorkerChild[] = [];
  const pool = composeWorkerPool({
    admission: h.profile.admission, sessionGeneration: h.profile.machine.readProfileRegistry().sessionGeneration,
    profileRoot: join(h.profile.stateRoot, "browsers"), database, clock: h.clock, scheduler: new ManualScheduler(h.clock),
    maxWorkers: 1, ids: { uuid: randomUUID }, lifecycle: testRunService(database, h.clock),
    launch: { command: process.execPath, cwd: h.profile.workspace, prefixArgs: [], environment: {} },
    spawn: scriptedWorkerSpawner(children), onFault: error => { throw error; }, settleExit() {},
  });
  return pool.queuedWorkflows([writeFixtureDescriptor.id]);
}

function logsAnswer(h: Harness, database: AuthorityDatabase, run: RunRecord) {
  const reader = createTrustRunReader(database, h.clock);
  const descriptors = { resolve: (workflowId: string) => workflowId === writeFixtureDescriptor.id ? writeFixtureDescriptor : undefined };
  const projection = createOperatorProjection({
    database, stateRoot: h.profile.stateRoot, clock: h.clock, appVersion: "0.1.0",
    descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(database.authority),
    descriptors, reader,
  });
  const deps: RunDetailQueryDeps = {
    runReader: reader, timeline: database.authority.timelineEvents, stateRoot: h.profile.stateRoot, projection, clock: h.clock,
    cancelledAnswerAudit, operatorName: () => "Operator",
    authority: { getRun: id => database.authority.runs.get(id), getWriteIntent: id => database.authority.writeIntents.get(id),
      latestCheckpoint: () => undefined, listCheckpoints: () => [], listGateResults: () => [] },
    descriptors, canonical: { reader, database, descriptors },
  };
  const section = buildGateParkSection(deps, run.envelope.runId, "parked-write");
  assert.ok(section.section === "parked-write");
  return section.payload.decision?.answer;
}

function answerAbsent(h: Harness, run: RunRecord) {
  const intent = workersWorld.parkedIntent(h.database);
  assert.ok(intent.status === "parked");
  createReceiptService({ database: h.database, descriptors: [writeFixtureDescriptor], runReader: createTrustRunReader(h.database, h.clock) }).ensureReceipt(run.envelope.runId);
  const target = { runId: run.envelope.runId, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation };
  const command = workersWorld.resolutionCommand("resolve-write-absent", target, {});
  const result = h.kernel.execute({ ...command, requestedAt: h.clock.now().toISOString() });
  assert.equal(result.state, "applied");
  return { intent, result, target };
}

async function settleOnce(h: Harness, database: AuthorityDatabase, run: RunRecord) {
  const pending = nextCancelledAnswer(database, writeFixtureDescriptor.id, h.clock.now().toISOString());
  assert.ok(pending);
  const stores = buildWriteFixtureRegistry(h.world);
  const sessions = await writeFixtureSessionManager(writeFixtureSessions(h.world), stores, h.clock);
  const probe = absentProbeEvidence(h.clock.now().toISOString());
  const intent = workersWorld.parkedIntent(database);
  h.world.probeResults.push({ ...probe, evidence: { ...probe.evidence, idempotencyKeyDigest: intent.idempotencyKeyDigest } });
  const slot = database.authority.workerSlots.active(writeFixtureDescriptor.id)[0];
  assert.ok(slot);
  const worker = { database, descriptor: writeFixtureDescriptor, workerId: WorkerIdSchema.parse(slot.workerId), ids: systemIdFactory,
    assertCurrent: () => assert.ok(database.authority.workerSlots.get(slot.workerId)), sessions, signal: new AbortController().signal,
    probe: { stores, sessions, clock: h.clock, scheduler: h.scheduler, taskDeadlineMs: 60_000, log: recordingLogger().log } };
  await readCancelledAnswer(worker, pending);
  await readCancelledAnswer(worker, pending);
  assert.equal(nextCancelledAnswer(database, writeFixtureDescriptor.id, h.clock.now().toISOString()), undefined);
  assert.equal(database.authority.writeIntents.get(intent.writeIntentId)?.status, "retryable");
  assert.deepEqual(database.authority.runs.get(run.envelope.runId)?.lifecycle, run.lifecycle);
}

function refuseSecondAnswer(h: Harness, run: RunRecord) {
  const intent = workersWorld.parkedIntent(h.database);
  const refused = h.kernel.execute({ ...workersWorld.resolutionCommand("resolve-write-absent", {
    runId: run.envelope.runId, expectedVersion: run.version,
    writeIntentId: intent.writeIntentId, intentGeneration: intent.generation,
  }, {}), requestedAt: h.clock.now().toISOString() });
  assert.equal(refused.state, "rejected");
}

async function holdUnread(h: Harness, run: RunRecord, database = h.database) {
  h.clock.advanceWall(WORKER_REQUEST_DEADLINE_MS);
  assert.ok(nextCancelledAnswer(database, writeFixtureDescriptor.id, h.clock.now().toISOString()));
  assert.equal(logsAnswer(h, database, database.authority.runs.get(run.envelope.runId) ?? run)?.optionId, "not-saved");
  if (database === h.database) refuseSecondAnswer(h, run);
}

it("settles a cancelled-save answer given with no worker running", async () => {
  const h = await roundTrip();
  await h.park();
  const run = cancel(h, WRITE_FIXTURE_RUN_ID);
  const clicks = h.world.events.filter(event => event.startsWith("commit-click:"));
  const { result } = answerAbsent(h, run);
  assert.deepEqual(capacityOf(h).queuedWorkflows(result), [writeFixtureDescriptor.id]);
  assert.deepEqual(processDemand(h), [writeFixtureDescriptor.id]);
  assert.equal(logsAnswer(h, h.database, run)?.optionId, "not-saved");
  await holdUnread(h, run);
  await settleOnce(h, h.database, run);
  assert.deepEqual(h.world.events.filter(event => event.startsWith("commit-click:")), clicks);
});

it("settles a cancelled-save answer after the only worker stayed busy past 120 seconds", async () => {
  const h = await roundTrip();
  await h.park();
  const run = cancel(h, WRITE_FIXTURE_RUN_ID);
  const clicks = h.world.events.filter(event => event.startsWith("commit-click:"));
  const { result } = answerAbsent(h, run);
  assert.deepEqual(capacityOf(h).queuedWorkflows(result), [writeFixtureDescriptor.id]);
  await holdUnread(h, run);
  assert.deepEqual(processDemand(h), [writeFixtureDescriptor.id]);
  await settleOnce(h, h.database, run);
  assert.deepEqual(h.world.events.filter(event => event.startsWith("commit-click:")), clicks);
});

it("settles a cancelled-save answer after restart before a worker reads it", async () => {
  const h = await roundTrip();
  await h.park();
  const run = cancel(h, WRITE_FIXTURE_RUN_ID);
  const clicks = h.world.events.filter(event => event.startsWith("commit-click:"));
  const { result } = answerAbsent(h, run);
  assert.deepEqual(capacityOf(h).queuedWorkflows(result), [writeFixtureDescriptor.id]);
  assert.deepEqual(processDemand(h), [writeFixtureDescriptor.id]);
  refuseSecondAnswer(h, run);
  const restarted = h.restart();
  const restored = restarted.database.authority.runs.get(run.envelope.runId);
  assert.ok(restored);
  assert.ok(nextCancelledAnswer(restarted.database, writeFixtureDescriptor.id, h.clock.now().toISOString()));
  assert.equal(logsAnswer(h, restarted.database, restored)?.optionId, "not-saved");
  assert.deepEqual(processDemand(h, restarted.database), [writeFixtureDescriptor.id]);
  await holdUnread(h, restored, restarted.database);
  await settleOnce(h, restarted.database, restored);
  assert.deepEqual(h.world.events.filter(event => event.startsWith("commit-click:")), clicks);
});
