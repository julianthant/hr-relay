import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, it, vi } from "vitest";
import { composeWorkerPool } from "../../../../../src/backend/app/composition/dashboard/worker-process.js";
import { createRunWorkerCapacity, RunWorkerStartupError } from "../../../../../src/backend/runs/commands/run-worker-capacity.js";
import { lifecycleCommandId } from "../../../../../src/backend/runs/lifecycle/run-record-service.js";
import { requireStoppedPool, WorkerPoolError } from "../../../../../src/backend/runtime/workers/worker-pool.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { admitFixtureSlot, testRunService } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_RUN_ID as runId } from "../../../../support/fixtures/write-sequencer-contracts.js";
import { unverifiedWriteDescriptor, writeFixtureDescriptor, writeFixtureQueuedRun } from "../../../../support/fixtures/write-sequencer-descriptors.js";
import { createParkedWriteRoundTripTestWorld } from "../../../../support/helpers/backend/parked-write-round-trip-world.js";
import { scriptedWorkerSpawner, type ScriptedWorkerChild } from "../../../../support/helpers/backend/fake-worker-port.js";

const writes = createParkedWriteRoundTripTestWorld();
afterEach(writes.cleanup);

it("reports a failed spawn and restores the held Check when a second slot must wait", () => checkStartup("throw"));

it.each(["exits", "ready"] as const)("owns the Check until the automatic replacement is settled when it reports %s", checkStartup);

async function checkStartup(mode: "throw" | "exits" | "ready") {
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
  const children: ScriptedWorkerChild[] = [];
  const spawn = vi.fn(mode === "throw" ? () => { throw failure; } : scriptedWorkerSpawner(children, { ready: false }));
  const settlement = Promise.withResolvers<void>();
  const settleExit = vi.fn(async () => {
    if (mode === "throw") assert.fail("no worker exists to exit");
    if (children.length === 2) await settlement.promise;
  });
  const requested = writes.parkedIntent(database);
  const workers = composeWorkerPool({
    admission: profile.admission, sessionGeneration: profile.machine.readProfileRegistry().sessionGeneration,
    profileRoot: join(profile.stateRoot, "browsers"), database, clock, scheduler, maxWorkers: 1, ids: { uuid: randomUUID },
    lifecycle: testRunService(database, clock, unverifiedWriteDescriptor()), spawn,
    launch: { command: process.execPath, cwd: profile.workspace, prefixArgs: [], environment: {} },
    onFault: error => { faults.push(error); }, settleExit,
  });
  const capacity = createRunWorkerCapacity({ kernel, authority: database.authority, clock,
    nextRosterSize: workers.nextRosterSize, ensureRunning: workers.ensureRunning, own: workers.own,
    reportDetachedFailure: error => { failures.push(error); }, startupPendingChanged: () => {} });
  try {
    capacity.restore([workflow], configSnapshotId, clock.now());
    if (mode !== "throw") {
      await vi.waitFor(() => assert.equal(children.length, 1));
      const first = children[0];
      assert.ok(first);
      first.exit(1, null);
      await vi.waitFor(() => assert.equal(children.length, 2));
      const replacement = children[1];
      assert.ok(replacement);
      assert.equal(replacement.workerId, first.workerId);
      assert.equal(capacity.startupPending(workflow), true);
      assert.deepEqual(runs.get(runId), queued);
      assert.deepEqual(failures, []);
      if (mode === "ready") replacement.ready();
      else {
        replacement.exit(1, null);
        await vi.waitFor(() => assert.equal(settleExit.mock.calls.length, 2));
        assert.equal(capacity.startupPending(workflow), true);
        assert.deepEqual(writes.parkedIntent(database), requested);
        assert.equal(lifecycleJournal.findAuditByCommand(restoreId), undefined);
        settlement.resolve();
      }
    }
    await vi.waitFor(() => assert.equal(capacity.startupPending(workflow), false));
    assert.equal(spawn.mock.calls.length, mode === "throw" ? 1 : 2);
    if (mode === "throw") {
      assert.deepEqual(workers.pool.snapshot(), []);
      assert.deepEqual(faults, [failure]);
    } else {
      assert.equal(faults.length, mode === "ready" ? 1 : 2);
      assert.ok(faults.every(error => error instanceof WorkerPoolError && error.code === "WORKER_EXITED"));
      assert.equal(workers.pool.snapshot()[0]?.state, mode === "ready" ? "running" : "exited");
    }
    if (mode === "ready") {
      assert.deepEqual(failures, []);
      assert.deepEqual(runs.get(runId), queued);
      assert.deepEqual(writes.parkedIntent(database), requested);
      assert.equal(lifecycleJournal.findAuditByCommand(restoreId), undefined);
    } else {
      assert.equal(failures.length, 1);
      const [error] = failures;
      assert.ok(error instanceof RunWorkerStartupError);
      assert.equal(error.cause, mode === "throw" ? failure : faults[0]);
      assert.equal(error.failure.code, "RUN_QUEUED_WORKER_UNAVAILABLE");
      assert.equal(error.failure.state, "refused");
      assert.deepEqual(runs.get(runId)?.lifecycle, parked.lifecycle);
      assert.match(error.failure.message, /parked/u);
    }
    assert.deepEqual(runs.get(sibling.envelope.runId), sibling);
  } finally {
    settlement.resolve();
    requireStoppedPool(await workers.pool.stopAll("shutdown"));
  }
  const restored = runs.get(runId), journal = lifecycleJournal.findAuditByCommand(restoreId);
  assert.ok(restored);
  if (mode === "ready") {
    assert.equal(journal, undefined);
    assert.deepEqual(restored, queued);
  } else assert.ok(journal && restored.version === queued.version + 1);
  assert.equal(restored.claimGeneration, queued.claimGeneration);
  const reopened = fixture.restart().database;
  assert.deepEqual(reopened.authority.runs.get(runId), restored);
  assert.deepEqual(reopened.authority.runs.get(sibling.envelope.runId), sibling);
  assert.deepEqual(writes.parkedIntent(reopened), mode === "ready" ? requested : { ...intent, version: intent.version + 2, updatedAt: clock.now().toISOString() });
  assert.deepEqual(reopened.authority.commandAudits.findByCommand(check.commandId), audit);
  assert.deepEqual(reopened.authority.lifecycleJournal.findAuditByCommand(checkId), continuation);
  assert.deepEqual(reopened.authority.lifecycleJournal.findAuditByCommand(restoreId), journal);
  assert.deepEqual(reopened.authority.writeAttempts.listByIntent(intent.writeIntentId), attempts);
  assert.deepEqual(reopened.authority.timelineEvents.page({ runId }), timeline);
  assert.deepEqual(world.events, events);
}
