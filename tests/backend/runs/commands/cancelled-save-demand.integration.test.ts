import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, it } from "vitest";
import { composeWorkerPool } from "../../../../src/backend/app/composition/dashboard/worker-process.js";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { cancelledAnswerAudit } from "../../../../src/backend/runs/commands/command-kernel.js";
import { createRunWorkerCapacity } from "../../../../src/backend/runs/commands/run-worker-capacity.js";
import { createTrustRunReader } from "../../../../src/backend/runs/trust/canonical-reader.js";
import { buildGateParkSection } from "../../../../src/backend/runs/queries/run-detail/gate-park.js";
import type { RunDetailQueryDeps } from "../../../../src/backend/runs/queries/run-detail-types.js";
import { nextCancelledAnswer } from "../../../../src/backend/runtime/writes/cancelled-save-read.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { WORKER_REQUEST_DEADLINE_MS } from "../../../../src/models/run/worker-control.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { answerCancelledAbsent, cancelParkedSave, settleCancelledAbsent } from "../../../support/helpers/backend/cancelled-save-harness.js";
import { scriptedWorkerSpawner, type ScriptedWorkerChild } from "../../../support/helpers/backend/fake-worker-port.js";
import { ManualScheduler } from "../../../support/helpers/phase1f-executor-harness.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { receiptWriteDescriptor as writeFixtureDescriptor, receiptWriteRun as writeFixtureQueuedRun } from "../../../support/fixtures/cancelled-save.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";

const workersWorld = createParkedWriteRoundTripTestWorld(writeFixtureQueuedRun);
const roundTrip = () => workersWorld.roundTrip(writeFixtureDescriptor, undefined, writeFixtureDescriptor);
afterEach(workersWorld.cleanup);
type Harness = Awaited<ReturnType<typeof workersWorld.roundTrip>>;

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
  const run = cancelParkedSave(h, WRITE_FIXTURE_RUN_ID);
  const clicks = h.world.events.filter(event => event.startsWith("commit-click:"));
  const { result } = answerCancelledAbsent(h, run, workersWorld.resolutionCommand);
  assert.deepEqual(capacityOf(h).queuedWorkflows(result), [writeFixtureDescriptor.id]);
  assert.deepEqual(processDemand(h), [writeFixtureDescriptor.id]);
  assert.equal(logsAnswer(h, h.database, run)?.optionId, "not-saved");
  await holdUnread(h, run);
  await settleCancelledAbsent(h, h.database, run);
  assert.deepEqual(h.world.events.filter(event => event.startsWith("commit-click:")), clicks);
});

it("settles a cancelled-save answer after the only worker stayed busy past 120 seconds", async () => {
  const h = await roundTrip();
  await h.park();
  const run = cancelParkedSave(h, WRITE_FIXTURE_RUN_ID);
  const clicks = h.world.events.filter(event => event.startsWith("commit-click:"));
  const { result } = answerCancelledAbsent(h, run, workersWorld.resolutionCommand);
  assert.deepEqual(capacityOf(h).queuedWorkflows(result), [writeFixtureDescriptor.id]);
  await holdUnread(h, run);
  assert.deepEqual(processDemand(h), [writeFixtureDescriptor.id]);
  await settleCancelledAbsent(h, h.database, run);
  assert.deepEqual(h.world.events.filter(event => event.startsWith("commit-click:")), clicks);
});

it("settles a cancelled-save answer after restart before a worker reads it", async () => {
  const h = await roundTrip();
  await h.park();
  const run = cancelParkedSave(h, WRITE_FIXTURE_RUN_ID);
  const clicks = h.world.events.filter(event => event.startsWith("commit-click:"));
  const { result } = answerCancelledAbsent(h, run, workersWorld.resolutionCommand);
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
  await settleCancelledAbsent(h, restarted.database, restored);
  assert.deepEqual(h.world.events.filter(event => event.startsWith("commit-click:")), clicks);
});
