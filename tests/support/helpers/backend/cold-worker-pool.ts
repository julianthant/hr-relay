import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { vi } from "vitest";
import { composeWorkerPool } from "../../../../src/backend/app/composition/dashboard/worker-process.js";
import { createDashboardCommandService } from "../../../../src/backend/runs/commands/command-service.js";
import type { CommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import { createRunWorkerCapacity } from "../../../../src/backend/runs/commands/run-worker-capacity.js";
import { reconcileExitedWorker } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { requireStoppedPool, WORKER_IDLE_TIMEOUT_MS } from "../../../../src/backend/runtime/workers/worker-pool.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import type { WorkerSlotRecord } from "../../../../src/models/run/worker-slot.js";
import type { testRunService } from "../../fixtures/run-lifecycle-fixtures.js";
import type { BoundProfileStorageFixture } from "../admission-fixture.js";
import { ManualScheduler } from "../phase1f-executor-harness.js";
import { scriptedWorkerSpawner, type ScriptedWorkerChild } from "./fake-worker-port.js";
import type { ControlHarness } from "./dashboard-pool-world.js";
export function coldPool({ database, clock, profile }: Pick<ControlHarness, "database" | "clock"> & { profile: BoundProfileStorageFixture },
  lifecycle: ReturnType<typeof testRunService>, maxWorkers = 1,
  options: Partial<Pick<Parameters<typeof composeWorkerPool>[0], "preflight" | "spawn">> = {}) {
  const lock = profile.admission.lifetime;
  assert.ok(lock instanceof RuntimeLifetimeLock);
  const scheduler = new ManualScheduler(clock), children: ScriptedWorkerChild[] = [], failures: Error[] = [];
  const workers = composeWorkerPool({
    admission: profile.admission, sessionGeneration: profile.machine.readProfileRegistry().sessionGeneration,
    profileRoot: join(profile.stateRoot, "browsers"), database, clock, scheduler, maxWorkers, ids: { uuid: randomUUID }, lifecycle,
    launch: { command: process.execPath, cwd: profile.workspace, prefixArgs: [], environment: {} },
    spawn: scriptedWorkerSpawner(children), ...options, onFault: error => { failures.push(error); },
    settleExit: member => reconcileExitedWorker({ machine: profile.machine, admission: profile.admission, database,
      lifecycle, clock, lock, workerId: member.workerId }),
  });
  const capacity = (kernel: CommandKernel) => createRunWorkerCapacity({ kernel, authority: database.authority, clock,
      nextRosterSize: workers.nextRosterSize, ensureRunning: workers.ensureRunning,
      own: workers.own, reportDetachedFailure: error => { failures.push(error); }, startupPendingChanged: () => {} });
  const service = (kernel: CommandKernel) => {
    return createDashboardCommandService({ kernel, startWorkerCapacity: capacity(kernel),
      projection: { ingestAuthority() {}, refreshRun() {} } });
  };
  const envelope = () => ({ commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard" });
  const expire = async (slots: readonly WorkerSlotRecord[]) => {
    clock.advanceMonotonic(WORKER_IDLE_TIMEOUT_MS);
    const deadlines = scheduler.pending().filter(entry => entry.deadlineMonotonicMs === clock.monotonicMs());
    assert.equal(deadlines.length, slots.length);
    for (const deadline of deadlines) deadline.fire();
    await vi.waitFor(() => {
      for (const slot of slots) {
        const exit = workers.pool.snapshot().find(member => member.member.workerId === slot.workerId)?.exit;
        assert.ok(exit?.outcome === "stopped" && exit.reason === "idle" && exit.settlement === "settled");
      }
    });
    assert.equal(children.length, slots.length);
  };
  const claim = (slot: WorkerSlotRecord, runId: string) => {
    assert.deepEqual(failures, []);
    const outcome = lifecycle.claimNext({ commandId: randomUUID(), workflow: slot.workflow, workerId: slot.workerId,
      runtimeConfig: selectRunRuntime(database.authority) });
    assert.ok(outcome.state === "applied" && outcome.run.envelope.runId === runId, JSON.stringify(outcome));
    assert.equal(database.authority.runs.get(runId)?.lifecycle.state, "claimed");
  };
  const settle = (slot: WorkerSlotRecord) => {
    assert.deepEqual(failures, []);
    assert.deepEqual(lifecycle.claimNext({ commandId: randomUUID(), workflow: slot.workflow, workerId: slot.workerId,
      runtimeConfig: selectRunRuntime(database.authority) }), { state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } });
  };
  const close = async () => { requireStoppedPool(await workers.pool.stopAll("shutdown")); };
  return { workers, capacity, service, envelope, expire, claim, settle, close, children, failures };
}
export function recoverOwnedSyntheticClaim({ database, clock, profile }: Pick<ControlHarness, "database" | "clock"> & { profile: BoundProfileStorageFixture },
  lifecycle: ReturnType<typeof testRunService>, slot: WorkerSlotRecord, mode: string) {
  if (mode !== "real claim") return;
  const lock = profile.admission.lifetime;
  assert.ok(lock instanceof RuntimeLifetimeLock);
  reconcileExitedWorker({ machine: profile.machine, admission: profile.admission, database,
    lifecycle, clock, lock, workerId: slot.workerId });
}
