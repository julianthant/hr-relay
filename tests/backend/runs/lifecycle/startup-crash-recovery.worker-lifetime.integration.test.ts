import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it, vi } from "vitest";
import { reconcileExitedWorker, reconcileStartupCrash } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { admitFixtureSlot } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { createRunRecordServiceTestWorld } from "../../../support/helpers/backend/run-record-service-world.js";
import { attemptingOwnedWrite, ownedWorkerLifetimeFixture } from "../../../support/helpers/backend/worker-lifetime-world.js";

const world = createRunRecordServiceTestWorld();
afterEach(world.cleanup);

it("leaves a queued run claimable after startup recovery of an exited idle worker", async () => {
  const f = await ownedWorkerLifetimeFixture(world);
  try {
    const queued = world.created(f.service, f.request);
    await f.dispose();
    f.clock.advanceWall(120_000); f.clock.advanceMonotonic(120_000);
    reconcileStartupCrash({ ...f, lifecycle: f.service, lock: f.lifetime });
    const claimed = f.database.authority.runs.claimNext({ workflow: f.slot.workflow, workerId: f.slot.workerId, now: f.clock.now().toISOString() });
    assert.ok(claimed.state === "claimed");
    assert.equal(claimed.run.envelope.runId, queued.envelope.runId);
  } finally { await f.dispose(); }
});

for (const scenario of ["interrupted", "startup-cancelled", "global-cancelled", "attempting-write", "cancelled-attempting-write"] as const) it(
  `controller recovers ${scenario} without another claim`, async () => {
    const f = await ownedWorkerLifetimeFixture(world, { fenceInOwner: scenario.endsWith("attempting-write") });
    try {
      const queued = world.created(f.service, f.request);
      const claimed = f.database.authority.runs.claimNext({ workflow: f.slot.workflow, workerId: f.slot.workerId, now: f.now });
      assert.ok(claimed.state === "claimed", "the actual child must own the claim");
      let intentId: string | undefined;
      if (scenario.endsWith("attempting-write")) {
        const claim = { workerId: f.slot.workerId, claimGeneration: claimed.run.claimGeneration };
        const validating = f.database.authority.runs.transition({ runId: queued.envelope.runId,
          expectedVersion: claimed.run.version, claim, now: f.now,
          lifecycle: { ...claimed.run.lifecycle, state: "validating" } });
        assert.ok(validating.state === "applied");
        const running = f.database.authority.runs.transition({ runId: queued.envelope.runId,
          expectedVersion: validating.run.version, claim, now: f.now,
          lifecycle: { ...validating.run.lifecycle, state: "running", currentNodeId: "crm-dates" } });
        assert.ok(running.state === "applied");
        intentId = (await attemptingOwnedWrite(f, running.run)).writeIntentId;
      } else if (scenario.endsWith("cancelled")) {
        assert.equal(f.service.transition({ commandId: randomUUID(), runId: queued.envelope.runId,
          expectedVersion: claimed.run.version,
          lifecycle: { state: "terminal", outcome: "cancelled", endedAt: f.now } }).state, "applied");
      }
      if (scenario === "cancelled-attempting-write") {
        const current = f.database.authority.runs.get(queued.envelope.runId);
        assert.ok(current);
        assert.equal(f.service.transition({ commandId: randomUUID(), runId: queued.envelope.runId,
          expectedVersion: current.version,
          lifecycle: { state: "terminal", outcome: "cancelled", endedAt: f.now } }).state, "applied");
      }
      await f.dispose();
      if (scenario === "startup-cancelled") {
        const before = f.database.authority.runs.get(queued.envelope.runId);
        assert.ok(before);
        const generation = f.database.getMeta().authorityGeneration;
        for (const drift of [
          { expectedVersion: before.version + 1 },
          { claim: { workerId: "person-lookup-worker-999", claimGeneration: before.claimGeneration } },
          { now: new Date(Date.parse(before.envelope.enqueuedAt) - 1).toISOString() },
        ]) {
          assert.throws(() => f.service.recoverCrash({ commandId: randomUUID(), runId: queued.envelope.runId,
            expectedVersion: before.version, claim: { workerId: f.slot.workerId, claimGeneration: before.claimGeneration },
            now: f.now, ...drift }, f.lifetime), /crash-recovery-claim-changed/u);
          assert.deepEqual(f.database.authority.runs.get(queued.envelope.runId), before);
          assert.equal(f.database.getMeta().authorityGeneration, generation);
        }
      }
      f.clock.advanceWall(scenario === "global-cancelled" ? 600_000 : 2_000);
      f.clock.advanceMonotonic(2_000);
      const reconcile = () => scenario === "global-cancelled"
        ? reconcileExitedWorker({ ...f, lifecycle: f.service, lock: f.lifetime,
          workerId: f.slot.workerId })
        : reconcileStartupCrash({ ...f, lifecycle: f.service, lock: f.lifetime });
      reconcile();
      const recovered = f.database.authority.runs.get(queued.envelope.runId);
      assert.ok(recovered);
      assert.equal(recovered.envelope.attempt, claimed.run.envelope.attempt);
      assert.equal(recovered.claimGeneration, claimed.run.claimGeneration);
      if (scenario.endsWith("attempting-write")) {
        assert.ok(recovered.lifecycle.state === "parked-write");
        assert.equal(recovered.lifecycle.writeIntentId, intentId);
        assert.equal(f.database.authority.runResults.get(queued.envelope.runId), undefined);
      } else {
        assert.ok(recovered.lifecycle.state === "terminal");
        assert.equal(recovered.lifecycle.outcome, scenario === "interrupted" ? "failed" : "cancelled");
        if (scenario === "interrupted") assert.equal(f.database.authority.failures.listByRun(queued.envelope.runId)[0]?.code,
          "RUN_INTERRUPTED_BY_CRASH");
        else assert.deepEqual(recovered.lifecycle, { state: "terminal", outcome: "cancelled", endedAt: f.clock.now().toISOString() });
        const terminal = f.database.authority.timelineEvents.page({ runId: queued.envelope.runId })
          .flatMap(record => record.payload.kind === "span" ? [record.payload.event] : [])
          .filter(event => event.t === "span.ended" && event.kind === "run");
        assert.equal(terminal.length, 1);
        assert.equal(terminal[0]?.attempt, claimed.run.envelope.attempt);
        assert.equal(terminal[0]?.traceId, claimed.run.envelope.traceId);
        assert.ok(terminal[0]?.t === "span.ended");
        assert.equal(terminal[0].outcome, recovered.lifecycle.outcome);
      }
      const notifications = f.database.authority.notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID);
      reconcile();
      assert.deepEqual(f.database.authority.runs.get(queued.envelope.runId), recovered);
      assert.deepEqual(f.database.authority.notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID), notifications);
    } finally { await f.dispose(); }
  });

it("releases only the crashed worker's Duo lease when its exit is settled", async () => {
  const f = await ownedWorkerLifetimeFixture(world);
  try {
    const own = "ab".repeat(32), peer = "cd".repeat(32);
    const other = f.database.withAuthorityTransaction(repositories => admitFixtureSlot(repositories, f.slot.workflow, f.slot.poolIndex + 1, f.now));
    for (const [credentialKey, workerId] of [[own, f.slot.workerId], [peer, other.workerId]] as const)
      assert.equal(f.database.authority.duoCeremonyLeases.acquire({ credentialKey, workerId, system: "ucpath", now: f.now, ttlMs: 60_000 }).state, "acquired");
    await f.dispose();
    reconcileExitedWorker({ ...f, lifecycle: f.service, lock: f.lifetime, workerId: f.slot.workerId });
    assert.equal(f.database.authority.duoCeremonyLeases.get(own)?.state, "released");
    assert.equal(f.database.authority.duoCeremonyLeases.get(peer)?.state, "held");
    const released = f.database.authority.notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID).filter(note => note.title === "RUN_CRASH_RESOURCES_RELEASED");
    assert.equal(released.length, 1);
  } finally { await f.dispose(); }
});

it("settles an exited worker from its own claims without decoding every run", async () => {
  const f = await ownedWorkerLifetimeFixture(world);
  try {
    const queued = world.created(f.service, f.request);
    const others = [1, 2, 3].map(n => world.created(f.service, { ...f.request, commandId: randomUUID(), matchKey: `synthetic-item-${String(n)}` }));
    const claimed = f.database.authority.runs.claimNext({ workflow: f.slot.workflow, workerId: f.slot.workerId, now: f.now });
    assert.ok(claimed.state === "claimed" && claimed.run.envelope.runId === queued.envelope.runId);
    await f.dispose();
    f.clock.advanceWall(2_000); f.clock.advanceMonotonic(2_000);
    const fullScan = vi.spyOn(f.database.custody, "readProfileResourceCustody");
    reconcileExitedWorker({ ...f, lifecycle: f.service, lock: f.lifetime, workerId: f.slot.workerId });
    assert.equal(fullScan.mock.calls.length, 0);
    assert.equal(f.database.authority.runs.get(queued.envelope.runId)?.lifecycle.state, "terminal");
    for (const run of others) assert.deepEqual(f.database.authority.runs.get(run.envelope.runId), run);
  } finally { await f.dispose(); }
});
