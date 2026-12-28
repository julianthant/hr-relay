import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, it, vi } from "vitest";
import { composeWorkerPool } from "../../../../../src/backend/app/composition/dashboard/worker-process.js";
import { createRunWorkerCapacity, RunWorkerStartupError } from "../../../../../src/backend/runs/commands/run-worker-capacity.js";
import { lifecycleCommandId } from "../../../../../src/backend/runs/lifecycle/run-record-service.js";
import { requireStoppedPool } from "../../../../../src/backend/runtime/workers/worker-pool.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { admitFixtureSlot, testRunService } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_RUN_ID as runId } from "../../../../support/fixtures/write-sequencer-contracts.js";
import { unverifiedWriteDescriptor, writeFixtureDescriptor, writeFixtureQueuedRun } from "../../../../support/fixtures/write-sequencer-descriptors.js";
import { createParkedWriteRoundTripTestWorld } from "../../../../support/helpers/backend/parked-write-round-trip-world.js";

const writes = createParkedWriteRoundTripTestWorld();
afterEach(writes.cleanup);

it("reports a failed spawn and restores the held Check when a second slot must wait", async () => {
  const fixture = await writes.roundTrip(writeFixtureDescriptor, undefined, writeFixtureDescriptor);
  const { database, clock, profile, kernel, scheduler, world } = fixture;
  await fixture.park(true);
  const { runs, workerSlots, lifecycleJournal, commandAudits, writeAttempts, timelineEvents } = database.authority;
  const parked = runs.get(runId), intent = writes.parkedIntent(database);
  assert.ok(parked?.lifecycle.state === "parked-write" && intent.status === "parked");
  const { workflow, configSnapshotId, configFingerprint } = parked.envelope;
  database.withAuthorityTransaction(repositories => admitFixtureSlot(repositories, workflow, 2, clock.now().toISOString()));
  assert.equal(workerSlots.active(workflow).length, 2);
  const check = writes.resolutionCommand("recheck-write", { runId, expectedVersion: parked.version,
    writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
  assert.equal(kernel.execute(check).state, "applied");
  const queued = runs.get(runId);
  assert.ok(queued?.lifecycle.state === "queued");
  const preview = RunRecordSchema.parse(writeFixtureQueuedRun({ runId: randomUUID(), itemId: randomUUID(), dryRun: true }));
  const sibling = RunRecordSchema.parse({ ...preview, envelope: { ...preview.envelope, configSnapshotId, configFingerprint } });
  assert.equal(runs.enqueue(sibling).state, "inserted");
  const attempts = writeAttempts.listByIntent(intent.writeIntentId), events = [...world.events];
  assert.equal(attempts.length, 1);
  const timeline = timelineEvents.page({ runId }), audit = commandAudits.findByCommand(check.commandId);
  const checkId = lifecycleCommandId("write-recheck", check.commandId);
  const continuation = lifecycleJournal.findAuditByCommand(checkId);
  const restoreId = lifecycleCommandId("held-write-recheck", { runId, version: queued.version });
  assert.ok(audit && continuation);
  assert.equal(lifecycleJournal.findAuditByCommand(restoreId), undefined);
  const failure = new Error("Fixture spawn failed"), faults: Error[] = [], failures: Error[] = [];
  const spawn = vi.fn(() => { throw failure; });
  const workers = composeWorkerPool({
    admission: profile.admission, sessionGeneration: profile.machine.readProfileRegistry().sessionGeneration,
    profileRoot: join(profile.stateRoot, "browsers"), database, clock, scheduler, maxWorkers: 1, ids: { uuid: randomUUID },
    lifecycle: testRunService(database, clock, unverifiedWriteDescriptor()), spawn,
    launch: { command: process.execPath, cwd: profile.workspace, prefixArgs: [], environment: {} },
    onFault: error => { faults.push(error); }, settleExit: () => assert.fail("no worker exists to exit"),
  });
  const capacity = createRunWorkerCapacity({ kernel, authority: database.authority, clock,
    nextRosterSize: workers.nextRosterSize, ensureRunning: workers.ensureRunning, own: workers.own,
    reportDetachedFailure: error => { failures.push(error); }, startupPendingChanged: () => {} });
  try {
    capacity.restore([workflow], configSnapshotId, clock.now());
    await vi.waitFor(() => assert.equal(capacity.startupPending(workflow), false));
    assert.equal(spawn.mock.calls.length, 1);
    assert.deepEqual(workers.pool.snapshot(), []);
    assert.deepEqual(faults, [failure]);
    const [error] = failures;
    assert.ok(error instanceof RunWorkerStartupError);
    assert.equal(error.cause, failure);
    assert.equal(error.failure.code, "RUN_QUEUED_WORKER_UNAVAILABLE");
    assert.equal(error.failure.state, "refused");
    assert.deepEqual(runs.get(runId)?.lifecycle, parked.lifecycle);
    assert.deepEqual(runs.get(sibling.envelope.runId), sibling);
  } finally { requireStoppedPool(await workers.pool.stopAll("shutdown")); }
  const restored = runs.get(runId), journal = lifecycleJournal.findAuditByCommand(restoreId);
  assert.ok(journal && restored?.version === queued.version + 1);
  assert.equal(restored.claimGeneration, queued.claimGeneration);
  const reopened = fixture.restart().database;
  assert.deepEqual(reopened.authority.runs.get(runId), restored);
  assert.deepEqual(reopened.authority.runs.get(sibling.envelope.runId), sibling);
  assert.deepEqual(writes.parkedIntent(reopened), { ...intent, version: intent.version + 2, updatedAt: clock.now().toISOString() });
  assert.deepEqual(reopened.authority.commandAudits.findByCommand(check.commandId), audit);
  assert.deepEqual(reopened.authority.lifecycleJournal.findAuditByCommand(checkId), continuation);
  assert.deepEqual(reopened.authority.lifecycleJournal.findAuditByCommand(restoreId), journal);
  assert.deepEqual(reopened.authority.writeAttempts.listByIntent(intent.writeIntentId), attempts);
  assert.deepEqual(reopened.authority.timelineEvents.page({ runId }), timeline);
  assert.deepEqual(world.events, events);
});
