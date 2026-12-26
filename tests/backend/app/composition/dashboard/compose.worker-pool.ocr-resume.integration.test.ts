import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { afterEach, it } from "vitest";
import { composeWorkerPool } from "../../../../../src/backend/app/composition/dashboard/worker-process.js";
import { createCommandKernel } from "../../../../../src/backend/runs/commands/command-kernel.js";
import { createDashboardCommandService } from "../../../../../src/backend/runs/commands/command-service.js";
import { createRunWorkerCapacity } from "../../../../../src/backend/runs/commands/run-worker-capacity.js";
import { selectRunRuntime } from "../../../../../src/backend/runs/settings/run-settings.js";
import { WORKER_IDLE_TIMEOUT_MS } from "../../../../../src/backend/runtime/workers/worker-pool.js";
import { PreflightRunnerTimeoutError } from "../../../../../src/models/preflight/preflight.js";
import { workerPoolMember } from "../../../../../src/models/run/worker-slot.js";
import { PREFLIGHT_CHECKS } from "../../../../../src/models/runtime/runtime-dependencies.js";
import { PreflightAdmissionRefusal, PreflightAdmissionScopeSchema } from "../../../../../src/rules/preflight/preflight-admission.js";
import { NO_INTAKE_PROJECTIONS, UNSTORED_CONFIG_IDENTITY, UNWIRED_INTAKE_PARSER } from "../../../../support/fixtures/intake-kernel-seams.js";
import { testWorkerLifetime } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { scriptedWorkerSpawner, type ScriptedWorkerChild } from "../../../../support/helpers/backend/fake-worker-port.js";
import { createOcrReviewWorld } from "../../../../support/helpers/backend/ocr-review-world.js";
import { captureLogs } from "../../../../support/helpers/storage/captured-logs.js";

const world = createOcrReviewWorld();
afterEach(world.cleanup);
type Fixture = Awaited<ReturnType<typeof world.fixture>>;
type TimeoutMode = "transient" | "persistent";

function capacityFixture(f: Fixture) {
  const { clock, database, admission, canonical, root, harness: { scheduler, authority } } = f;
  const workflow = root.descriptor.id;
  const children: ScriptedWorkerChild[] = [], detached: Promise<void>[] = [], failures: Error[] = [];
  const active = database.authority.runtimeConfig.get();
  assert.ok(active);
  const scope = PreflightAdmissionScopeSchema.parse({ configFingerprint: active.configFingerprint,
    configSnapshotId: active.configSnapshotId, descriptorFingerprint: root.descriptor.contractFingerprint,
    requestedCapabilities: ["executor.run"] });
  const check = PREFLIGHT_CHECKS.find(spec => spec.id === "authority.health");
  assert.ok(check);
  const timeout = new PreflightAdmissionRefusal("unavailable", "Fixture launch check did not finish.", {
    cause: new PreflightRunnerTimeoutError(check.id, check.timeoutMs),
  });
  let remainingTimeouts = 0;
  const workers = composeWorkerPool({ admission, database, clock, scheduler, sessionGeneration: 1, maxWorkers: 2,
    profileRoot: authority.stateRoot, ids: { uuid: randomUUID }, lifecycle: canonical.lifecycle,
    launch: { command: "fixture-worker", cwd: authority.stateRoot, environment: {}, prefixArgs: [] },
    spawn: scriptedWorkerSpawner(children), settleExit() {}, onFault: error => { failures.push(error); },
    preflight: { currentScope: () => scope, admission: { async prepare() {
      if (remainingTimeouts > 0) { remainingTimeouts -= 1; throw timeout; }
    }, assertReady() {} } },
  });
  const unexpected = (): never => assert.fail("unrequested fixture effect");
  const kernel = createCommandKernel({ authority: database, lifecycle: canonical.lifecycle, clock, ids: { uuid: randomUUID },
    appVersion: "0.1.0", descriptors: { resolve: f.resolve }, configIdentity: UNSTORED_CONFIG_IDENTITY,
    intakeParser: UNWIRED_INTAKE_PARSER, intakeProjections: NO_INTAKE_PROJECTIONS,
    writeResolution: { recheck: unexpected, resolveAbsent: unexpected }, workerRuntime: { pool: workers.seam } });
  const capacity = createRunWorkerCapacity({ kernel, authority: database.authority, clock, nextRosterSize: workers.nextRosterSize,
    ensureRunning: workers.ensureRunning, own: work => { detached.push(work); workers.own(work); },
    reportDetachedFailure: error => { failures.push(error); }, startupPendingChanged() {} });
  const commands = createDashboardCommandService({ kernel, startWorkerCapacity: capacity,
    projection: { ingestAuthority() {}, refreshRun() {} } });
  return { workers, commands, children, failures, detached, workflow,
    forceTimeout(mode: TimeoutMode) { remainingTimeouts = mode === "transient" ? 1 : Number.POSITIVE_INFINITY; } };
}

async function retireIdleWorker(f: Fixture, h: ReturnType<typeof capacityFixture>): Promise<void> {
  const { member, workerId } = testWorkerLifetime(f.database, h.workflow, 1);
  await h.workers.seam.ensure(workerPoolMember(member));
  const [child] = h.children;
  assert.ok(child);
  const deadline = f.clock.monotonicMs() + WORKER_IDLE_TIMEOUT_MS;
  const timer = f.harness.scheduler.pending().find(entry => entry.deadlineMonotonicMs === deadline);
  assert.ok(timer, "an idle worker must retire at the normal deadline");
  f.clock.advanceMonotonic(WORKER_IDLE_TIMEOUT_MS);
  timer.fire();
  await setImmediate();
  await setImmediate();
  assert.equal(child.exited, true);
  assert.equal(h.workers.pool.snapshot().find(view => view.member.workerId === workerId)?.exit?.settlement, "settled");
  assert.deepEqual(h.children.length, 1);
}

it.each(["transient", "persistent"] as const)("handles a %s launch timeout after the OCR review outlives its worker", async mode => {
  const f = await world.fixture({ coordinator: true, record: true, dryRun: true });
  const h = capacityFixture(f);
  const { database, canonical, parentRun } = f;
  const signal = new AbortController().signal;
  const logs = captureLogs(database);
  try {
    assert.equal((await h.commands.submit(f.command("correct-ocr-record", 1))).state, "applied");
    assert.equal(database.authority.runs.get(f.run.envelope.runId)?.lifecycle.state, "parked-gate");
    await retireIdleWorker(f, h);
    h.forceTimeout(mode);
    assert.equal((await h.commands.submit(f.approval())).state, "applied");
    await Promise.all(h.detached);
    const continuation = database.authority.runs.get(f.run.envelope.runId);
    assert.ok(continuation?.lifecycle.state === "queued");
    if (mode === "persistent") {
      assert.equal(h.children.length, 1);
      const notes = logs.timeline().flatMap(({ payload }) => payload.kind === "note" && "runId" in payload.note
        && payload.note.runId === continuation.envelope.runId ? [payload.note.message] : []);
      assert.ok(notes.some(note => /PREFLIGHT_TIMEOUT.*authority\.health.*Preflight/u.test(note)), "the queued OCR continuation must show the refused check");
      return;
    }
    assert.equal(h.children.length, 2, "OCR release must recover capacity after one timeout");
    const replacement = h.children[1];
    assert.ok(replacement && !replacement.exited);
    assert.equal((await canonical.step(parentRun, signal)).run.envelope.runId, continuation.envelope.runId);
    assert.equal((await canonical.step(parentRun, signal)).outcome.state, "yielded-delegation");
    const claimed = canonical.lifecycle.claimNext({ commandId: randomUUID(), workflow: h.workflow,
      workerId: replacement.workerId, runtimeConfig: selectRunRuntime(database.authority) });
    assert.ok(claimed.state === "applied" && claimed.run.envelope.workflow === "emergency-contact-member");
    assert.deepEqual(h.failures, []);
  } finally {
    try { await h.workers.pool.stopAll("shutdown"); } finally { logs.unbind(); }
  }
});

it.each(["transient", "persistent"] as const)("handles a %s launch timeout before Add workers completes", async mode => {
  const f = await world.fixture({ coordinator: true, record: true, dryRun: true });
  const h = capacityFixture(f);
  try {
    const { workerPools, workerSlots } = f.database.authority;
    const before = workerSlots.active(h.workflow);
    h.forceTimeout(mode);
    const result = await h.commands.submit({ commandId: randomUUID(), requestedAt: f.clock.now().toISOString(), requestedBy: "local-operator",
      source: "dashboard", family: "worker-browser", type: "plan-worker-count", target: { workflowId: h.workflow,
        expectedVersion: workerPools.get(h.workflow)?.version ?? 0 }, payload: { desiredWorkers: before.length + 1 } });
    if (mode === "persistent") {
      assert.equal(result.state, "rejected");
      assert.ok("message" in result && /PREFLIGHT_TIMEOUT.*authority\.health/u.test(result.message));
      assert.deepEqual(workerSlots.active(h.workflow), before);
      assert.deepEqual(h.children, []);
    } else {
      assert.equal(result.state, "applied");
      assert.deepEqual(h.workers.pool.snapshot().map(view => view.state), ["running", "running"]);
    }
  } finally {
    await h.workers.pool.stopAll("shutdown");
  }
});
