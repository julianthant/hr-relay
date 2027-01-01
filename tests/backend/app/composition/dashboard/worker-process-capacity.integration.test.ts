import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, it, vi } from "vitest";
import { createDebugEventWriter } from "../../../../../src/backend/logs/debug-events.js";
import { supervisorReporter } from "../../../../../src/backend/app/composition/dashboard/supervisor-fault.js";
import { selectRunRuntime } from "../../../../../src/backend/runs/settings/run-settings.js";
import { composeWorkerPool } from "../../../../../src/backend/app/composition/dashboard/worker-process.js";
import { createRunWorkerCapacity, RunWorkerStartupError } from "../../../../../src/backend/runs/commands/run-worker-capacity.js";
import { lifecycleCommandId } from "../../../../../src/backend/runs/lifecycle/run-record-service.js";
import { requireStoppedPool, WorkerPoolError } from "../../../../../src/backend/runtime/workers/worker-pool.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { admitFixtureSlot, testRunService, testWorkerLifetime } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_RUN_ID as runId } from "../../../../support/fixtures/write-sequencer-contracts.js";
import { unverifiedWriteDescriptor, writeFixtureDescriptor, writeFixtureQueuedRun } from "../../../../support/fixtures/write-sequencer-descriptors.js";
import { createParkedWriteRoundTripTestWorld } from "../../../../support/helpers/backend/parked-write-round-trip-world.js";
import { scriptedWorkerSpawner, type ScriptedWorkerChild } from "../../../../support/helpers/backend/fake-worker-port.js";

const writes = createParkedWriteRoundTripTestWorld();
afterEach(writes.cleanup);

it("reports a failed spawn and restores the held Check when a second slot must wait", () => checkStartup("throw"));

it.each(["exits", "ready"] as const)("owns the Check until the automatic replacement is settled when it reports %s", checkStartup);

const late = ["unclaimed", "shutdown", "claimed", "changed", "sibling"] as const;
it.each(late)("revalidates the ready replacement after settlement with %s work", checkStartup);
it("reports the parked Check through a detached setup refusal", () => checkStartup("setup"));

const reported = ["before ready", "after ready", "replacement before ready", "replacement after ready"] as const;
it.each(reported)("reports the validated claim failure and park together %s without another launch", checkStartup);

type StartupMode = "throw" | "exits" | "ready" | "setup" | typeof late[number] | typeof reported[number];

async function prepareStartup(mode: StartupMode) {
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
  const preview = RunRecordSchema.parse(writeFixtureQueuedRun({ runId: "ffffffff-ffff-4fff-8fff-ffffffffffff", itemId: randomUUID(), dryRun: true }));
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
    if (children.length === (mode === "sibling" ? 3 : mode === "before ready" || mode === "after ready" ? 1 : 2)) await settlement.promise;
  });
  const requested = writes.parkedIntent(database);
  const lines: string[] = [], debug: unknown[] = [];
  const writer = createDebugEventWriter({ clock, build: "fixture", enqueue: async record => {
    debug.push(record.payload.event);
    return "inserted";
  } });
  const report = supervisorReporter(writer, line => lines.push(line));
  return { fixture, database, clock, profile, kernel, scheduler, world, runs, lifecycleJournal, parked, workflow, configSnapshotId,
    queued, sibling, intent, attempts, events, timeline, audit, checkId, continuation, restoreId, failure, faults, failures, children,
    spawn, settlement, settleExit, requested, lines, debug, report, check };
}

type Startup = Awaited<ReturnType<typeof prepareStartup>>;

async function checkStartup(mode: StartupMode) {
  const context = await prepareStartup(mode);
  const { database, clock, profile, kernel, scheduler, runs, lifecycleJournal, parked, workflow, configSnapshotId,
    queued, sibling, restoreId, failure, faults, failures, children, spawn, settlement, settleExit, requested, lines, debug, report } = context;
  const coded = reported.some(value => value === mode);
  const lateExit = late.some(value => value === mode);
  const restoredLate = mode === "unclaimed";
  let expected = queued;
  const workers = composeWorkerPool({
    admission: profile.admission, sessionGeneration: profile.machine.readProfileRegistry().sessionGeneration,
    profileRoot: join(profile.stateRoot, "browsers"), database, clock, scheduler, maxWorkers: mode === "sibling" ? 2 : 1, ids: { uuid: randomUUID },
    lifecycle: testRunService(database, clock, unverifiedWriteDescriptor()), spawn,
    launch: { command: process.execPath, cwd: profile.workspace, prefixArgs: [], environment: {} },
    onFault: error => {
      faults.push(error);
      report(error);
    }, settleExit,
  });
  const capacity = createRunWorkerCapacity({ kernel, authority: database.authority, clock,
    nextRosterSize: workers.nextRosterSize, ensureRunning: workers.ensureRunning, own: workers.own,
    reportDetachedFailure: error => {
      failures.push(error);
      report(error);
    }, startupPendingChanged: () => {} });
  const exitAfterReady = async (first: ScriptedWorkerChild, replacement: ScriptedWorkerChild) => {
    replacement.ready();
    await vi.waitFor(() => assert.equal(capacity.startupPending(workflow), false));
    if (mode === "claimed" || mode === "changed") {
      const service = testRunService(database, clock, writeFixtureDescriptor);
      const { workerId } = testWorkerLifetime(database, workflow, 2);
      const result = mode === "claimed"
        ? service.claimNext({ commandId: randomUUID(), workflow, workerId, runtimeConfig: selectRunRuntime(database.authority) })
        : service.pause({ commandId: randomUUID(), runId, expectedVersion: queued.version, origin: "shutdown" });
      assert.ok(result.state === "applied");
      assert.equal(result.run.envelope.runId, runId);
      expected = result.run;
    }
    replacement.exit(1, null);
    await vi.waitFor(() => assert.equal(settleExit.mock.calls.length, 2));
    assert.deepEqual(runs.get(runId), expected);
    assert.equal(lifecycleJournal.findAuditByCommand(restoreId), undefined);
    const stopping = mode === "shutdown" ? workers.pool.stopAll("shutdown") : undefined;
    settlement.resolve();
    if (stopping) requireStoppedPool(await stopping);
    await vi.waitFor(() => assert.equal(workers.pool.snapshot().find(view => view.member.workerId === first.workerId)?.exit?.settlement, "settled"));
    assert.equal(spawn.mock.calls.length, mode === "sibling" ? 3 : 2);
    assert.deepEqual(failures, []);
    if (restoredLate) {
      const fault = faults.at(-1);
      assert.ok(fault instanceof RunWorkerStartupError);
      assert.equal(fault.cause, faults[0]);
      assert.deepEqual(runs.get(runId)?.lifecycle, parked.lifecycle);
    } else assert.deepEqual(runs.get(runId), expected);
  };
  const checkEarlyOutcome = () => {
    assert.equal(spawn.mock.calls.length, mode === "throw" || mode === "setup" ? 1 : 2);
    if (mode === "throw") {
      assert.deepEqual(workers.pool.snapshot(), []);
      assert.deepEqual(faults, [failure]);
    } else if (mode !== "setup") {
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
  };
  const replace = async () => {
    if (mode === "sibling") {
      await vi.waitFor(() => assert.equal(children.length, 2));
      children[1]?.ready();
    } else await vi.waitFor(() => assert.equal(children.length, 1));
    const first = children[0];
    assert.ok(first);
    first.exit(1, null);
    await vi.waitFor(() => assert.equal(children.length, mode === "sibling" ? 3 : 2));
    const replacement = children.at(-1);
    assert.ok(replacement);
    assert.equal(replacement.workerId, first.workerId);
    assert.equal(capacity.startupPending(workflow), true);
    assert.deepEqual(runs.get(runId), queued);
    assert.deepEqual(failures, []);
    if (lateExit) {
      await exitAfterReady(first, replacement);
    } else if (mode === "ready") replacement.ready();
    else {
      replacement.exit(1, null);
      await vi.waitFor(() => assert.equal(settleExit.mock.calls.length, 2));
      assert.equal(capacity.startupPending(workflow), true);
      assert.deepEqual(writes.parkedIntent(database), requested);
      assert.equal(lifecycleJournal.findAuditByCommand(restoreId), undefined);
      settlement.resolve();
    }
  };
  const reportFailure = async () => {
    await vi.waitFor(() => assert.equal(children.length, 1));
    const count = mode.startsWith("replacement") ? 2 : 1;
    if (count === 2) {
      children[0]?.exit(1, null);
      await vi.waitFor(() => assert.equal(children.length, count));
    }
    const child = children.at(-1);
    assert.ok(child);
    const ready = mode.endsWith("after ready");
    if (ready) {
      child.ready();
      await vi.waitFor(() => assert.equal(capacity.startupPending(workflow), false));
    }
    child.emit({ kind: "worker-failed", code: "RUN_READ_UNAVAILABLE" });
    child.exit(1, null);
    await vi.waitFor(() => assert.equal(settleExit.mock.calls.length, count));
    assert.deepEqual(runs.get(runId), queued);
    assert.deepEqual(writes.parkedIntent(database), requested);
    assert.equal(lifecycleJournal.findAuditByCommand(restoreId), undefined);
    settlement.resolve();
    await vi.waitFor(() => assert.ok(lifecycleJournal.findAuditByCommand(restoreId)));
    const exit = workers.pool.snapshot()[0]?.exit;
    assert.ok(exit?.outcome === "crashed" && exit.settlement === "settled");
    assert.equal(exit.failureCode, "RUN_READ_UNAVAILABLE");
    assert.equal(spawn.mock.calls.length, count);
    requireReportedFailure(context, ready);
    assert.deepEqual(runs.get(runId)?.lifecycle, parked.lifecycle);
  };
  const exerciseStartup = async () => {
    try {
      capacity.restore([workflow], configSnapshotId, clock.now());
      if (coded) await reportFailure();
      else if (mode === "setup") {
        await vi.waitFor(() => assert.equal(children.length, 1));
        children[0]?.emit({ kind: "worker-setup-refused", code: "DUO_READY_CREDENTIAL_REQUIRED" });
        children[0]?.exit(1, null);
      } else if (mode !== "throw") {
        await replace();
      }
      await vi.waitFor(() => assert.equal(capacity.startupPending(workflow), false));
      if (!lateExit && !coded) {
        checkEarlyOutcome();
      }
      const parkedReport = !lateExit && mode !== "ready" || restoredLate;
      assert.equal(lines.filter(line => line.includes("remains parked")).length, parkedReport ? 1 : 0);
      assert.equal(debug.filter(event => JSON.stringify(event).includes("remains parked")).length, parkedReport ? 1 : 0);
      assert.doesNotMatch(JSON.stringify([lines, debug]), /Fixture spawn failed/u);
      assert.deepEqual(runs.get(sibling.envelope.runId), sibling);
    } finally {
      settlement.resolve();
      requireStoppedPool(await workers.pool.stopAll("shutdown"));
    }
  };
  await exerciseStartup();
  requirePersistedStartup(context, expected, mode === "ready" || lateExit && !restoredLate);
}

function requirePersistedStartup(context: Startup, expected: Startup["queued"], retained: boolean) {
  const { runs, lifecycleJournal, restoreId, queued, fixture, sibling, requested, intent, clock, check, audit,
    checkId, continuation, attempts, timeline, world, events } = context;
  const restored = runs.get(runId), journal = lifecycleJournal.findAuditByCommand(restoreId);
  assert.ok(restored);
  if (retained) {
    assert.equal(journal, undefined);
    assert.deepEqual(restored, expected);
  } else assert.ok(journal && restored.version === queued.version + 1);
  assert.equal(restored.claimGeneration, expected.claimGeneration);
  const reopened = fixture.restart().database;
  assert.deepEqual(reopened.authority.runs.get(runId), restored);
  assert.deepEqual(reopened.authority.runs.get(sibling.envelope.runId), sibling);
  assert.deepEqual(writes.parkedIntent(reopened), retained ? requested : { ...intent, version: intent.version + 2, updatedAt: clock.now().toISOString() });
  assert.deepEqual(reopened.authority.commandAudits.findByCommand(check.commandId), audit);
  assert.deepEqual(reopened.authority.lifecycleJournal.findAuditByCommand(checkId), continuation);
  assert.deepEqual(reopened.authority.lifecycleJournal.findAuditByCommand(restoreId), journal);
  assert.deepEqual(reopened.authority.writeAttempts.listByIntent(intent.writeIntentId), attempts);
  assert.deepEqual(reopened.authority.timelineEvents.page({ runId }), timeline);
  const claims = reopened.authority.runStateFacts.list(runId).filter(row => row.fact.kind === "claimed");
  assert.equal(claims.length, expected.claimGeneration);
  if (expected.lifecycle.state === "claimed") {
    const owner = claims.at(-1)?.fact;
    assert.ok(owner?.kind === "claimed" && owner.workerId === expected.lifecycle.workerId);
  }
  assert.deepEqual(world.events, events);
}

function requireReportedFailure({ faults, failures, lines, debug }: Startup, ready: boolean) {
  if (!ready) {
    const startup = faults.at(-1);
    assert.ok(startup instanceof WorkerPoolError && startup.code === "WORKER_EXITED");
    assert.ok(startup.cause instanceof WorkerPoolError && startup.cause.code === "RUN_READ_UNAVAILABLE");
  }
  const error = ready ? faults.at(-1) : failures.at(-1);
  assert.ok(error instanceof RunWorkerStartupError);
  assert.equal(error.failure.code, "RUN_QUEUED_WORKER_UNAVAILABLE");
  assert.equal(error.failure.detail, "Worker unavailable");
  assert.match(error.failure.message, /remains parked/u);
  assert.doesNotMatch(JSON.stringify(error.failure), /RUN_READ_UNAVAILABLE|WORKER_EXITED/u);
  const line = lines.find(value => value.includes("remains parked"));
  assert.ok(line?.includes("RUN_READ_UNAVAILABLE"));
  const events = debug.filter(event => JSON.stringify(event).includes("remains parked"));
  assert.equal(events.length, 1);
  const parkedEvent = events[0];
  assert.ok(parkedEvent && typeof parkedEvent === "object" && "correlationId" in parkedEvent);
  assert.ok(debug.some(event => event && typeof event === "object" && "correlationId" in event && event.correlationId === parkedEvent.correlationId
    && "code" in event && event.code === "RUN_READ_UNAVAILABLE"));
}
