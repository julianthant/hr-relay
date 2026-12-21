import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { createWorkerDemand } from "../../../../../src/backend/app/composition/dashboard/worker-process-capacity.js";
import { createWorkerPool, requireStoppedPool } from "../../../../../src/backend/runtime/workers/worker-pool.js";
import { WorkerControlRefusal } from "../../../../../src/models/run/worker-control.js";
import { workerPoolMember } from "../../../../../src/models/run/worker-slot.js";
import type { RunRecord } from "../../../../../src/models/run/record.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT, NOW } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN, sequentialIdFactory, WORKFLOW_ID } from "../../../../support/fixtures/phase1f-run-fixtures.js";
import { admitFixtureSlot } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { openBoundDatabaseFixture } from "../../../../support/helpers/admission-fixture.js";
import { ScriptedWorkerChild } from "../../../../support/helpers/backend/fake-worker-port.js";
import { ManualScheduler } from "../../../../support/helpers/phase1f-executor-harness.js";

const spawnFailed = new Error("spawn-failed");
const startFailed = new WorkerControlRefusal("worker-start-failed");
const closes: { close(): Promise<void> }[] = [];
afterEach(async () => {
  const pending = closes.splice(0).reverse(), failures: unknown[] = [];
  for (const opened of pending) { try { await opened.close(); } catch (error) { failures.push(error); } }
  if (failures.length > 0) throw new AggregateError(failures, "worker-process-capacity fixture cleanup failed");
});

async function openedDemand(ensure: (member: ReturnType<typeof workerPoolMember>) => Promise<void>) {
  const clock = manualClock(new Date(NOW));
  const fixture = await openBoundDatabaseFixture("worker-process-capacity-start", clock);
  closes.push(fixture);
  const { database, profile } = fixture;
  database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  const slot = database.withAuthorityTransaction(repos => admitFixtureSlot(repos, WORKFLOW_ID, 1, clock.now().toISOString()));
  assert.equal(database.authority.runs.enqueue(QUEUED_RUN).state, "inserted");
  const queued = database.authority.runs.get(QUEUED_RUN.envelope.runId);
  assert.ok(queued);
  const profileId = profile.admission.profileBinding.profileId;
  const sessionGeneration = profile.machine.readProfileRegistry().sessionGeneration;
  const pool = createWorkerPool({
    profileId, sessionGeneration, clock, scheduler: new ManualScheduler(clock), platform: process.platform, ids: sequentialIdFactory("f"),
    settleExit: () => undefined,
    spawn: member => new ScriptedWorkerChild(7001, {
      command: process.execPath, cwd: profile.workspace, environment: {},
      args: ["--worker-id", member.workerId, "--profile-id", profileId, "--session-generation", String(sessionGeneration)],
    }, { ready: true, exitOnStop: true, reply: () => ({ state: "done", result: null }) }),
  });
  closes.push({ close: async () => { requireStoppedPool(await pool.stopAll("shutdown")); } });
  const restored: { candidates: readonly RunRecord[]; workflowId: string }[] = [];
  const demand = createWorkerDemand({
    database, clock, pool, maxWorkers: 1, waiting: new Set(), signal: new AbortController().signal, preflight: async () => undefined, ensure,
    lifecycle: {
      transition: () => { throw new Error("unrequested transition"); },
      restoreColdPreflightRechecks(candidates, workflowId) { restored.push({ candidates, workflowId }); },
    },
  });
  return { demand, pool, slot, queued, restored };
}

it.each([
  ["spawn rejects", async (): Promise<void> => { throw spawnFailed; }, spawnFailed],
  ["start settles without a worker", async (): Promise<void> => undefined, startFailed],
] as const)("restores the pre-spawn recheck snapshot when %s", async (_title, ensure, expected) => {
  const { demand, queued, restored } = await openedDemand(ensure);
  await assert.rejects(demand.ensureRunning(WORKFLOW_ID), expected);
  assert.equal(restored.length, 1);
  assert.equal(restored[0]?.workflowId, WORKFLOW_ID);
  assert.deepEqual(restored[0]?.candidates.map(run => [run.envelope.runId, run.version]), [[queued.envelope.runId, queued.version]]);
});

it("leaves the queued recheck when a worker is already running", async () => {
  const { demand, pool, slot, restored } = await openedDemand(async () => { throw spawnFailed; });
  await pool.start(workerPoolMember(slot));
  await demand.ensureRunning(WORKFLOW_ID);
  assert.deepEqual(restored, []);
});
