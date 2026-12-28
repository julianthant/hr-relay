import { supervisorFaultMessage } from "../../../../src/backend/app/composition/dashboard/supervisor-fault.js";
import { PARKED_START_FAILURE } from "../../../../src/backend/app/composition/dashboard/worker-process-start.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, describe, it, vi } from "vitest";
import { createDashboardPoolTestWorld } from "../../../support/helpers/backend/dashboard-pool-world.js";
import { createDelegationExecutionWorld } from "../../../support/helpers/backend/delegation-execution-world.js";
import { createOnboardingRunWorld } from "../../../support/helpers/backend/onboarding-run-world.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { scriptedWorkerSpawner, type ScriptedWorkerChild } from "../../../support/helpers/backend/fake-worker-port.js";
import { ManualScheduler } from "../../../support/helpers/phase1f-executor-harness.js";
import { childWaitModules } from "../../../support/fixtures/child-execution-workflows.js";
import { admitFixtureSlot, testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID, WRITE_FIXTURE_WORKFLOW_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { writeFixtureDescriptor, writeFixtureSaveDescriptor, writeFixtureQueuedRun } from "../../../support/fixtures/write-sequencer-descriptors.js";
import type { BoundProfileStorageFixture } from "../../../support/helpers/admission-fixture.js";
import { bindFixtureLogFiles } from "../../../support/helpers/storage/captured-logs.js";
import { PreflightAdmissionRefusal, PreflightAdmissionScopeSchema } from "../../../../src/rules/preflight/preflight-admission.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { PreflightCheckIdSchema } from "../../../../src/models/preflight/preflight-contract.js";
import { PreflightRunnerTimeoutError, preflightRunnerTimeout } from "../../../../src/models/preflight/preflight.js";
import { lifecycleCommandId } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { composeWorkerPool } from "../../../../src/backend/app/composition/dashboard/worker-process.js";
import { createDashboardCommandService } from "../../../../src/backend/runs/commands/command-service.js";
import type { CommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import { createRunWorkerCapacity } from "../../../../src/backend/runs/commands/run-worker-capacity.js";
import { reconcileExitedWorker } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { requireStoppedPool, WORKER_IDLE_TIMEOUT_MS } from "../../../../src/backend/runtime/workers/worker-pool.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { DESCRIPTORS } from "../../../../src/backend/app/registries/workflow-registry.js";
import { workerPoolMember, type WorkerSlotRecord } from "../../../../src/models/run/worker-slot.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { RerunSourceSchema } from "../../../../src/models/run/rerun.js";
import { descriptorRuntimeNodes } from "../../../../src/workflow-kit/workflow.js";
import type { ControlHarness } from "../../../support/helpers/backend/dashboard-pool-world.js";
const { WORKFLOW, WORKER_1, openControlHarness, dashboardLaunch, launchCommands, planWorkers, nextCommandId, envelope, memberTarget, view, waitForWorkerExit, cleanup } = createDashboardPoolTestWorld();
afterEach(cleanup);
const blockedJoin = childWaitModules("blocked");
const delegationWorld = createDelegationExecutionWorld(blockedJoin);
afterEach(delegationWorld.cleanup);
const writes = createParkedWriteRoundTripTestWorld();
afterEach(writes.cleanup);
const onboarding = createOnboardingRunWorld();
afterEach(onboarding.cleanup);
function coldPool({ database, clock, profile }: Pick<ControlHarness, "database" | "clock"> & { profile: BoundProfileStorageFixture },
  lifecycle: ReturnType<typeof testRunService>, maxWorkers = 1,
  options: Partial<Pick<Parameters<typeof composeWorkerPool>[0], "preflight" | "spawn">> = {}) {
  const lock = profile.admission.lifetime; assert.ok(lock instanceof RuntimeLifetimeLock);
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
async function delegatedFixture(workflows: ReturnType<typeof childWaitModules>, mode: "ok" | "fail", maxWorkers = 1) {
  const owner: { cold?: ReturnType<typeof coldPool> } = {};
  const f = await delegationWorld.fixture(undefined, mode, workflows, { workerRuntime: (authority, lifecycle) => {
    owner.cold = coldPool(authority, lifecycle, maxWorkers);
    return { pool: owner.cold.workers.seam };
  } });
  const { cold } = owner; assert.ok(cold);
  const { database, execution, run } = f, home = run.envelope.workflow;
  assert.equal((await execution.step(run, delegationWorld.SIGNAL)).outcome.state, "yielded-delegation");
  assert.equal((await execution.step(run, delegationWorld.SIGNAL)).outcome.state, "yielded-delegation");
  const [middle] = database.authority.runs.listChildren(run.envelope.runId); assert.ok(middle);
  const [leaf] = database.authority.runs.listChildren(middle.envelope.runId); assert.ok(leaf);
  const [slot] = database.authority.workerSlots.active(home); assert.ok(slot);
  const commands = cold.service(execution.kernel);
  const expire = async () => {
    assert.equal(database.authority.runs.get(run.envelope.runId)?.lifecycle.state, "queued");
    assert.notEqual(database.authority.dependencies.readiness(run.envelope.runId, "join").state, "ready");
    await cold.workers.seam.start(workerPoolMember(slot));
    await cold.expire([slot]);
  };
  const claim = (runId: string) => {
    assert.deepEqual(cold.children.map(child => child.workerId), [slot.workerId, slot.workerId]);
    assert.deepEqual(database.authority.workerSlots.active(leaf.envelope.workflow), []);
    cold.claim(slot, runId);
  };
  return { ...f, ...cold, cold, slot, commands, middle, leaf, expire, claim };
}
async function stopWorker(): Promise<void> {
  const f = await delegatedFixture(childWaitModules("manual-recovery"), "ok", 2);
  const home = f.run.envelope.workflow, leafId = f.leaf.envelope.runId;
  const member = () => {
    const current = f.workers.pool.snapshot().find(view => view.member.workerId === f.slot.workerId); assert.ok(current);
    return { workflowId: home, workerId: f.slot.workerId, lifetimeId: current.lifetimeId, expectedVersion: current.version };
  };
  try {
    const roster = f.database.authority.workerPools.get(home); assert.ok(roster);
    assert.equal((await f.execution.kernel.executeWorkerPool({ ...f.envelope(), family: "worker-browser", type: "plan-worker-count",
      target: { workflowId: home, expectedVersion: roster.version }, payload: { desiredWorkers: 2 } }, true)).state, "applied");
    const slots = f.database.authority.workerSlots.active(home);
    const other = slots.find(slot => slot.workerId !== f.slot.workerId); assert.ok(other);
    await f.workers.seam.start(workerPoolMember(f.slot));
    const first = f.children.find(child => child.workerId === f.slot.workerId); assert.ok(first);
    const claimed = f.execution.lifecycle.claimNext({ commandId: randomUUID(), workflow: home, workerId: f.slot.workerId,
      runtimeConfig: selectRunRuntime(f.database.authority) });
    assert.ok(claimed.state === "applied" && claimed.run.envelope.runId === leafId);
    first.emit({ kind: "worker-activity", activity: { state: "busy", runId: leafId } });
    assert.equal((await f.commands.submit({ ...f.envelope(), family: "worker-browser", type: "pause-worker", target: member() })).state, "applied");
    assert.equal(f.execution.lifecycle.acknowledgePause({ commandId: randomUUID(), runId: leafId,
      claim: { workerId: f.slot.workerId, claimGeneration: claimed.run.claimGeneration } }).state, "applied");
    first.emit({ kind: "worker-activity", activity: { state: "paused" } });
    await f.cold.expire([f.slot]);
    const result = await f.commands.submit({ ...f.envelope(), family: "worker-browser", type: "stop-worker", target: member() });
    assert.ok(result.state === "applied" && result.affectedTargets.some(target => target.family === "run" && target.runId === leafId), JSON.stringify(result));
    const leaf = f.database.authority.runs.get(leafId); assert.ok(leaf?.lifecycle.state === "terminal");
    assert.equal(leaf.lifecycle.outcome, "cancelled");
    assert.equal(f.database.authority.workerSlots.get(f.slot.workerId)?.paused, true);
    const parent = f.middle.envelope.runId;
    assert.equal(f.database.authority.dependencies.readiness(parent, "join").state, "ready");
    await vi.waitFor(() => assert.ok(f.workers.pool.snapshot().some(view => view.member.workerId === other.workerId && view.state === "running")));
    assert.equal(f.children.filter(child => child.workerId === other.workerId).length, 1);
    f.cold.claim(other, parent);
  } finally { await f.close(); }
}
async function resolveGate(): Promise<void> {
  const workflows = childWaitModules("gate"), f = await delegatedFixture(workflows, "ok");
  try {
    assert.equal((await f.execution.step(f.run, delegationWorld.SIGNAL)).outcome.state, "parked-gate");
    const leaf = f.database.authority.runs.get(f.leaf.envelope.runId); assert.ok(leaf?.lifecycle.state === "parked-gate");
    await f.expire();
    const gate = descriptorRuntimeNodes(workflows.leaf.descriptor).find(node => node.kind === "gate"); assert.ok(gate?.kind === "gate");
    const result = await f.commands.submit({ ...f.envelope(), family: "gate", type: "resolve-gate",
      target: { runId: leaf.envelope.runId, expectedVersion: leaf.version, gateId: leaf.lifecycle.gateId },
      payload: { result: { schemaHash: deriveSchemaHash(gate.result, "output"), value: { approved: true } } } });
    assert.ok(result.state === "applied" && result.affectedTargets.some(target => target.family === "run" && target.runId === leaf.envelope.runId), JSON.stringify(result));
    await vi.waitFor(() => assert.equal(f.children.length, 2));
    f.claim(leaf.envelope.runId);
  } finally { await f.close(); }
}
async function cancelRun(): Promise<void> {
  const f = await delegatedFixture(childWaitModules("manual-recovery"), "ok");
  try {
    const target = { runId: f.leaf.envelope.runId, expectedVersion: f.leaf.version };
    assert.equal((await f.commands.submit({ ...f.envelope(), family: "run", type: "pause", target })).state, "applied");
    await f.expire();
    const leaf = f.database.authority.runs.get(target.runId); assert.ok(leaf);
    const result = await f.commands.submit({ ...f.envelope(), family: "run", type: "cancel", target: { ...target, expectedVersion: leaf.version } });
    assert.equal(result.state, "applied", JSON.stringify(result));
    assert.equal(f.database.authority.dependencies.readiness(f.middle.envelope.runId, "join").state, "ready");
    await vi.waitFor(() => assert.equal(f.children.length, 2));
    f.claim(f.middle.envelope.runId);
  } finally { await f.close(); }
}

async function resolveWorkbookReference(): Promise<void> {
  const f = await onboarding.fixture("duplicate", { dryRun: true });
  const parked = f.park(f.start()), runId = parked.envelope.runId;
  const [slot] = f.database.authority.workerSlots.active(parked.envelope.workflow); assert.ok(slot);
  const cold = coldPool(f, testRunService(f.database, f.clock));
  try {
    await cold.workers.seam.start(workerPoolMember(slot));
    await cold.expire([slot]);
    const result = await cold.service(f.kernel).submit(f.choice(parked));
    assert.ok(result.state === "applied" && result.affectedTargets.some(target => target.family === "run" && target.runId === runId), JSON.stringify(result));
    await vi.waitFor(() => assert.equal(cold.workers.pool.snapshot()[0]?.state, "running"));
    assert.deepEqual(cold.children.map(child => child.workerId), [slot.workerId, slot.workerId]);
    cold.claim(slot, runId);
  } finally { await cold.close(); }
}

async function resolveParkedWrite(type: "recheck-write" | "resolve-write-absent" | "fail-read-back"): Promise<void> {
  const markFailed = type === "fail-read-back";
  const descriptor = markFailed ? writeFixtureSaveDescriptor : writeFixtureDescriptor;
  const f = await writes.roundTrip(descriptor, undefined, descriptor);
  const { clock, database, kernel, park, world } = f;
  if (markFailed) world.verifyResults.push({ state: "unknown", reason: "Read unavailable", observedAt: WRITE_FIXTURE_NOW });
  await park(!markFailed);
  const run = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  const [slot] = database.authority.workerSlots.active(WRITE_FIXTURE_WORKFLOW_ID);
  assert.ok(run?.lifecycle.state === "parked-write" && slot);
  const intent = writes.parkedIntent(database), lifecycle = testRunService(database, clock);
  const request = writes.resolutionCommand(type, { runId: run.envelope.runId, expectedVersion: run.version,
    writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
  const cold = coldPool(f, lifecycle);
  try {
    await cold.workers.seam.start(workerPoolMember(slot));
    await cold.expire([slot]);
    assert.equal((await cold.service(kernel).submit(request)).state, "applied");
    assert.equal(database.authority.runs.get(run.envelope.runId)?.lifecycle.state, "queued");
    await vi.waitFor(() => assert.equal(cold.workers.pool.snapshot()[0]?.state, "running"));
    assert.deepEqual(cold.children.map(child => child.workerId), [slot.workerId, slot.workerId]);
    if (markFailed) {
      const events = [...world.events];
      cold.settle(slot);
      assert.equal(database.authority.runs.get(run.envelope.runId)?.lifecycle.state, "terminal");
      assert.deepEqual(world.events, events);
    } else cold.claim(slot, run.envelope.runId);
  } finally { await cold.close(); }
}

async function ordinaryContinuation(type: "start-run" | "start-run (Rerun)" | "resume" | "retry" | "resume-worker"): Promise<void> {
  const h = await openControlHarness({}, undefined, { maxWorkers: 1 });
  await planWorkers(h, 1);
  await vi.waitFor(() => assert.equal(view(h).state, "running"));
  const runCommand = (type: "pause" | "cancel" | "resume" | "retry", runId: string) => ({
    ...envelope(h), family: "run", type, target: { runId, expectedVersion: h.database.authority.runs.get(runId)?.version },
  });
  let source: string | undefined;
  if (type !== "start-run") {
    const result = await h.kernel.executeStart(dashboardLaunch(h).request);
    assert.ok(result.state === "applied", JSON.stringify(result));
    const target = result.affectedTargets.find(target => target.family === "run");
    assert.ok(target?.family === "run");
    source = target.runId;
    if (type === "resume-worker") {
      const worker = h.children[0]; assert.ok(worker);
      const claim = h.lifecycle.claimNext({ commandId: randomUUID(), workflow: WORKFLOW, workerId: WORKER_1,
        runtimeConfig: selectRunRuntime(h.database.authority) });
      assert.ok(claim.state === "applied");
      worker.emit({ kind: "worker-activity", activity: { state: "busy", runId: source } });
      assert.equal((await h.kernel.executeWorkerPool({ ...envelope(h), type: "pause-worker", target: memberTarget(h) })).state, "applied");
      assert.equal(h.lifecycle.acknowledgePause({ commandId: nextCommandId(), runId: source,
        claim: { workerId: WORKER_1, claimGeneration: claim.run.claimGeneration } }).state, "applied");
      worker.emit({ kind: "worker-activity", activity: { state: "paused" } });
    } else {
      assert.equal(h.kernel.execute(runCommand(type === "resume" ? "pause" : "cancel", source)).state, "applied");
    }
  }
  await expireWorker(h);

  const commands = launchCommands(h);
  const result = await (async () => {
    if (type === "start-run") return commands.submit(dashboardLaunch(h).request);
    if (type === "resume-worker") return commands.submit({ ...envelope(h), type, target: memberTarget(h) });
    assert.ok(source);
    if (type === "resume" || type === "retry") return commands.submit(runCommand(type, source));
    const prior = h.database.authority.runs.get(source); assert.ok(prior);
    const target = { runId: source, expectedVersion: prior.version };
    const legacy = { ...envelope(h), family: "run", type: "recover-run", target };
    await assert.rejects(commands.submit(legacy), /Open Rerun/u);
    assert.equal(h.database.authority.commands.get(legacy.commandId), undefined);
    assert.equal(h.children.length, 1);
    const descriptor = DESCRIPTORS.find(candidate => candidate.id === WORKFLOW); assert.ok(descriptor);
    const rerunSource = RerunSourceSchema.parse({ ...target, intent: "rerun", selectedStepKeys: descriptor.timeline.map(step => step.key) });
    return commands.submit(dashboardLaunch(h, undefined, { rerunSource }).request);
  })();
  assert.ok(result.state === "applied", JSON.stringify(result));
  const run = result.affectedTargets.find(target => target.family === "run");
  assert.ok(run?.family === "run");
  const runId = type === "retry" ? result.affectedTargets.flatMap(target => target.family === "run" ? [target.runId] : [])
    .find(id => h.database.authority.runs.get(id)?.envelope.retryOf === source) : run.runId;
  assert.ok(runId);
  const queued = h.database.authority.runs.get(runId);
  assert.equal(queued?.lifecycle.state, "queued");
  if (type === "start-run (Rerun)") assert.equal(queued?.envelope.retryOf, source);
  await vi.waitFor(() => assert.equal(view(h).state, "running"));
  assert.deepEqual(h.children.map(child => child.workerId), [WORKER_1, WORKER_1]);
  const claimed = h.lifecycle.claimNext({ commandId: randomUUID(), workflow: WORKFLOW, workerId: WORKER_1,
    runtimeConfig: selectRunRuntime(h.database.authority) });
  assert.ok(claimed.state === "applied" && claimed.run.envelope.runId === runId, JSON.stringify(claimed));
  assert.deepEqual(h.detachedStartupFailures, []);
}

describe("cold capacity after a command commits", () => {
  const arms = ["start-run", "start-run (Rerun)", "resume", "retry", "resume-worker", "stop-worker", "cancel", "resolve-gate",
    "resolve-workbook-reference-row", "recheck-write", "resolve-write-absent", "fail-read-back"] as const;

  it.each(arms)("%s wakes an expired worker and allows its durable claim", async type => {
    if (type === "stop-worker") return stopWorker();
    if (type === "resolve-gate") return resolveGate();
    if (type === "cancel") return cancelRun();
    if (type === "resolve-workbook-reference-row") return resolveWorkbookReference();
    if (type === "recheck-write" || type === "resolve-write-absent" || type === "fail-read-back") return resolveParkedWrite(type);
    return ordinaryContinuation(type);
  }, 15_000);
});

describe("delegated work on demand", () => {
  it.each(["resume", "retry"] as const)("%s wakes the cold authenticated home and claims the descendant", async type => {
    const f = await delegatedFixture(blockedJoin, type === "retry" ? "fail" : "ok");
    const childId = f.leaf.envelope.runId;
    const command = (type: string, expectedVersion: number) => ({ ...f.envelope(), family: "run", type, target: { runId: childId, expectedVersion } });
    try {
      if (type === "retry") assert.equal((await f.execution.step(f.run, delegationWorld.SIGNAL)).outcome.state, "failed");
      else assert.equal((await f.commands.submit(command("pause", f.leaf.version))).state, "applied");
      await f.expire();
      const prior = f.database.authority.runs.get(childId); assert.ok(prior);
      const request = command(type, prior.version);
      const result = await f.commands.submit(request);
      assert.ok(result.state === "applied" && result.workerStartup === undefined, JSON.stringify(result));
      const next = type === "resume" ? childId : result.affectedTargets.flatMap(target => target.family === "run" ? [target.runId] : [])
        .find(runId => f.database.authority.runs.get(runId)?.envelope.retryOf === childId);
      assert.ok(next);
      assert.equal((await f.commands.submit(request)).state, "already-applied");
      f.claim(next);
    } finally { await f.close(); }
  });

});

async function expireWorker(h: ControlHarness, workerId: string = WORKER_1) {
  await vi.waitFor(() => assert.equal(view(h, workerId).state, "running"));
  h.clock.advanceMonotonic(WORKER_IDLE_TIMEOUT_MS);
  const deadline = h.scheduler.pending().find(entry => entry.deadlineMonotonicMs === h.clock.monotonicMs());
  assert.ok(deadline);
  deadline.fire();
  await waitForWorkerExit(h, workerId);
  const exit = view(h, workerId).exit;
  assert.ok(exit?.outcome === "stopped" && exit.reason === "idle");
  assert.equal(h.children.length, 1);
}

it.each([["recheck-write", "blocked"], ["resolve-write-absent", "blocked"], ["recheck-write", "timeout"]] as const)(
  "restores an audited %s when cold Preflight is %s before spawn", async (type, mode) => {
  const descriptor = writeFixtureDescriptor;
  const f = await writes.roundTrip();
  const { database, clock, kernel, world } = f;
  await f.park(true);
  const { runs, writeAttempts, commandAudits, lifecycleJournal, timelineEvents } = database.authority;
  const parked = runs.get(WRITE_FIXTURE_RUN_ID), intent = writes.parkedIntent(database);
  assert.ok(parked?.lifecycle.state === "parked-write" && intent.status === "parked");
  const attempts = writeAttempts.listByIntent(intent.writeIntentId), events = [...world.events];
  const timeline = timelineEvents.page({ runId: WRITE_FIXTURE_RUN_ID });
  const sibling = RunRecordSchema.parse(writeFixtureQueuedRun({ runId: randomUUID(), itemId: randomUUID(), dryRun: true }));
  const independent = RunRecordSchema.parse({ ...sibling, envelope: { ...sibling.envelope,
    configSnapshotId: parked.envelope.configSnapshotId, configFingerprint: parked.envelope.configFingerprint } });
  assert.equal(runs.enqueue(independent).state, "inserted");
  const scope = PreflightAdmissionScopeSchema.parse({ configSnapshotId: parked.envelope.configSnapshotId,
    configFingerprint: parked.envelope.configFingerprint, descriptorFingerprint: descriptor.contractFingerprint, requestedCapabilities: ["executor.run"] });
  const timeout = new PreflightRunnerTimeoutError(PreflightCheckIdSchema.parse("authority.health"), 1_000);
  const refusal = new PreflightAdmissionRefusal("blocked", "Fixture cold Preflight refused.", mode === "timeout" ? { cause: timeout } : undefined);
  const request = writes.resolutionCommand(type, { runId: parked.envelope.runId, expectedVersion: parked.version,
    writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
  const continuationId = lifecycleCommandId("write-recheck", request.commandId);
  let preparations = 0;
  let audit: ReturnType<typeof commandAudits.findByCommand>;
  let continuation: ReturnType<typeof lifecycleJournal.findAuditByCommand>;
  using logs = bindFixtureLogFiles(database, f.profile);
  const cold = coldPool(f, testRunService(database, clock), 1, { preflight: { currentScope: () => scope,
    admission: { async prepare() {
      if (preparations === 0) {
        audit = commandAudits.findByCommand(request.commandId);
        continuation = lifecycleJournal.findAuditByCommand(continuationId);
      }
      preparations += 1;
    }, assertReady() { throw refusal; } } } });
  try {
    const commands = cold.service(kernel);
    assert.equal((await commands.submit(request)).state, "applied");
    await vi.waitFor(() => assert.equal(cold.failures.length, 1));
    const failure = cold.failures[0];
    assert.ok(failure?.cause instanceof Error);
    assert.equal(failure.cause.cause, refusal);
    assert.equal(supervisorFaultMessage(failure), PARKED_START_FAILURE);
    assert.equal(preflightRunnerTimeout(failure), mode === "timeout" ? timeout : undefined);
    const restored = runs.get(parked.envelope.runId);
    assert.ok(restored?.lifecycle.state === "parked-write");
    assert.deepEqual(restored.lifecycle, parked.lifecycle);
    assert.equal(restored.version, parked.version + 2);
    assert.equal(restored.claimGeneration, parked.claimGeneration);
    const released = writes.parkedIntent(database);
    assert.ok(released.status === "parked");
    assert.equal(released.recheck, undefined);
    assert.equal(released.currentAttemptId, intent.currentAttemptId);
    assert.equal(released.generation, intent.generation);
    assert.equal(released.writeIntentId, intent.writeIntentId);
    assert.equal(released.bindingProofDigest, intent.bindingProofDigest);
    assert.equal(released.idempotencyKeyDigest, intent.idempotencyKeyDigest);
    assert.deepEqual(restored.envelope, parked.envelope);
    assert.deepEqual(released.authorityReason, intent.authorityReason);
    assert.deepEqual(writeAttempts.listByIntent(intent.writeIntentId), attempts);
    assert.ok(audit && continuation);
    assert.deepEqual(commandAudits.findByCommand(request.commandId), audit);
    assert.deepEqual(lifecycleJournal.findAuditByCommand(continuationId), continuation);
    const restoreId = lifecycleCommandId("held-write-recheck", { runId: parked.envelope.runId, version: parked.version + 1 });
    assert.ok(lifecycleJournal.findAuditByCommand(restoreId));
    const afterTimeline = timelineEvents.page({ runId: WRITE_FIXTURE_RUN_ID });
    assert.deepEqual(afterTimeline.filter(event => event.payload.kind === "write-parked"), timeline.filter(event => event.payload.kind === "write-parked"));
    if (mode === "timeout") assert.ok(logs.reader.page({ runId: WRITE_FIXTURE_RUN_ID }).some(event =>
      event.payload.kind === "note" && event.payload.note.level === "warn" && /PREFLIGHT_TIMEOUT.*authority\.health/u.test(event.payload.note.message)));
    assert.deepEqual(runs.get(independent.envelope.runId), independent);
    assert.deepEqual(database.authority.writeIntents.listByRun(independent.envelope.runId), []);
    assert.deepEqual(world.events, events);
    assert.deepEqual(cold.children, []);
    assert.equal((await commands.submit(request)).state, "already-applied");
    assert.equal(preparations, mode === "timeout" ? 2 : 1);
    assert.deepEqual(commandAudits.findByCommand(request.commandId), audit);
    assert.deepEqual(lifecycleJournal.findAuditByCommand(continuationId), continuation);
    assert.deepEqual(runs.get(parked.envelope.runId), restored);
  } finally { await cold.close(); }
}, 15_000);

it.each(["generic error", "aborted starts", "worker starts polling"] as const)("preserves the queued recheck through %s until startup cannot spawn a worker", async mode => {
  const f = await writes.roundTrip(writeFixtureDescriptor, undefined, writeFixtureDescriptor);
  await f.park(true);
  const { database, clock, kernel, world } = f;
  const { runs, writeAttempts, commandAudits, lifecycleJournal, timelineEvents, workerSlots } = database.authority;
  const parked = runs.get(WRITE_FIXTURE_RUN_ID), intent = writes.parkedIntent(database);
  assert.ok(parked?.lifecycle.state === "parked-write" && intent.status === "parked");
  const workflow = parked.envelope.workflow;
  const [slot] = workerSlots.active(workflow);
  assert.ok(slot);
  const request = writes.resolutionCommand("recheck-write", { runId: parked.envelope.runId, expectedVersion: parked.version,
    writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
  assert.equal(kernel.execute(request).state, "applied");
  const queued = runs.get(WRITE_FIXTURE_RUN_ID), requested = writes.parkedIntent(database);
  assert.ok(queued?.lifecycle.state === "queued" && requested.status === "parked" && requested.recheck?.commandId === request.commandId);
  const attempts = writeAttempts.listByIntent(intent.writeIntentId), events = [...world.events];
  const timeline = timelineEvents.page({ runId: WRITE_FIXTURE_RUN_ID });
  const audit = commandAudits.findByCommand(request.commandId);
  const continuationId = lifecycleCommandId("write-recheck", request.commandId);
  const continuation = lifecycleJournal.findAuditByCommand(continuationId);
  assert.ok(audit && continuation);
  const scope = PreflightAdmissionScopeSchema.parse({ configSnapshotId: queued.envelope.configSnapshotId,
    configFingerprint: queued.envelope.configFingerprint, descriptorFingerprint: writeFixtureDescriptor.contractFingerprint,
    requestedCapabilities: ["executor.run"] });
  const refusal = mode === "generic error" ? new Error("Fixture Preflight error") :
    new PreflightAdmissionRefusal("blocked", "Fixture cold Preflight refused.");
  const cold = coldPool(f, testRunService(database, clock), 1, { preflight: { currentScope: () => scope,
    admission: { async prepare(_scope, signal): Promise<void> {
      assert.equal(signal.aborted, false);
      if (mode === "aborted starts") {
        await cold.close();
        assert.equal(signal.aborted, true);
      }
      if (mode === "worker starts polling") {
        await cold.workers.pool.start(workerPoolMember(slot));
        assert.equal(cold.workers.running(workflow), true);
      }
      throw refusal;
    }, assertReady: () => assert.fail("failed Preflight cannot assert readiness") } } });
  try {
    await assert.rejects(cold.workers.ensureRunning(workflow), error =>
      mode === "generic error" ? error === refusal : error instanceof Error && error.cause === refusal);
    assert.deepEqual(runs.get(WRITE_FIXTURE_RUN_ID), queued);
    assert.deepEqual(writes.parkedIntent(database), requested);
    assert.deepEqual(writeAttempts.listByIntent(intent.writeIntentId), attempts);
    assert.deepEqual(commandAudits.findByCommand(request.commandId), audit);
    assert.deepEqual(lifecycleJournal.findAuditByCommand(continuationId), continuation);
    const restoreId = lifecycleCommandId("held-write-recheck", { runId: WRITE_FIXTURE_RUN_ID, version: queued.version });
    assert.equal(lifecycleJournal.findAuditByCommand(restoreId), undefined);
    assert.deepEqual(timelineEvents.page({ runId: WRITE_FIXTURE_RUN_ID }), timeline);
    assert.equal(kernel.execute(request).state, "already-applied");
    assert.deepEqual(world.events, events);
    assert.equal(cold.children.length, mode === "worker starts polling" ? 1 : 0);
  } finally { await cold.close(); }

  const spawnFailure = new Error("Fixture worker could not start");
  const startup = coldPool(f, testRunService(database, clock), 1, { spawn: () => { throw spawnFailure; } });
  try {
    const capacity = startup.capacity(kernel);
    const workflows = startup.workers.queuedWorkflows([workflow]);
    assert.deepEqual(workflows, [workflow]);
    capacity.restore(workflows, queued.envelope.configSnapshotId, clock.now());
    await vi.waitFor(() => assert.equal(startup.failures.length, 2));
    assert.equal(capacity.startupPending(workflow), false);
    assert.equal(startup.failures[0], spawnFailure);
    assert.equal(startup.failures[1]?.cause, spawnFailure);
    const restored = runs.get(WRITE_FIXTURE_RUN_ID);
    assert.deepEqual(restored?.lifecycle, parked.lifecycle);
    assert.equal(restored?.version, queued.version + 1);
    assert.deepEqual(startup.workers.queuedWorkflows([workflow]), []);
    assert.deepEqual(commandAudits.findByCommand(request.commandId), audit);
    assert.deepEqual(writeAttempts.listByIntent(intent.writeIntentId), attempts);
    assert.deepEqual(world.events, events);
  } finally { await startup.close(); }
  const reopened = f.restart().database;
  assert.deepEqual(reopened.authority.runs.get(WRITE_FIXTURE_RUN_ID)?.lifecycle, parked.lifecycle);
  assert.deepEqual(writes.parkedIntent(reopened), { ...intent, version: intent.version + 2, updatedAt: clock.now().toISOString() });
  assert.deepEqual(reopened.authority.lifecycleJournal.findAuditByCommand(continuationId), continuation);
  const restoreId = lifecycleCommandId("held-write-recheck", { runId: WRITE_FIXTURE_RUN_ID, version: queued.version });
  assert.ok(reopened.authority.lifecycleJournal.findAuditByCommand(restoreId));
  assert.deepEqual(reopened.authority.commandAudits.findByCommand(request.commandId), audit);
  assert.deepEqual(reopened.authority.writeAttempts.listByIntent(intent.writeIntentId), attempts);
}, 15_000);

it.each(["paused slot", "pause during Preflight", "stopped during Preflight", "stop after refusal", "paused idle exit", "real claim", "shutdown hold"] as const)(
  "checks worker ownership around refused Preflight with a %s", async mode => {
  const f = await writes.roundTrip(writeFixtureDescriptor, undefined, writeFixtureDescriptor);
  await f.park(true);
  const { database, clock, kernel, world } = f;
  const { runs, workerSlots, commandAudits, lifecycleJournal } = database.authority;
  const runId = WRITE_FIXTURE_RUN_ID;
  const parked = runs.get(runId), intent = writes.parkedIntent(database);
  assert.ok(parked?.lifecycle.state === "parked-write" && intent.status === "parked");
  const workflow = parked.envelope.workflow;
  const [slot] = workerSlots.active(workflow);
  assert.ok(slot);
  const now = clock.now().toISOString();
  const spare = database.withAuthorityTransaction(repositories => admitFixtureSlot(repositories, workflow, 2, now));
  const request = writes.resolutionCommand("recheck-write", { runId, expectedVersion: parked.version,
    writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
  assert.equal(kernel.execute(request).state, "applied");
  const queued = runs.get(runId), requested = writes.parkedIntent(database);
  assert.ok(queued?.lifecycle.state === "queued");
  const audit = commandAudits.findByCommand(request.commandId);
  const continuationId = lifecycleCommandId("write-recheck", request.commandId);
  const continuation = lifecycleJournal.findAuditByCommand(continuationId);
  const events = [...world.events];
  const scope = PreflightAdmissionScopeSchema.parse({ configSnapshotId: queued.envelope.configSnapshotId,
    configFingerprint: queued.envelope.configFingerprint, descriptorFingerprint: writeFixtureDescriptor.contractFingerprint, requestedCapabilities: ["executor.run"] });
  const refusal = new PreflightAdmissionRefusal("blocked", "Fixture Preflight refused.");
  const lifecycle = testRunService(database, clock);
  const cold = coldPool(f, lifecycle, mode === "paused idle exit" ? 1 : 2, { preflight: { currentScope: () => scope,
    admission: { async prepare() {
      if (mode === "pause during Preflight") await cold.workers.seam.direct(slot.workerId, "pause");
      if (mode === "stopped during Preflight") await cold.workers.seam.stop(slot.workerId, "operator");
      if (mode === "real claim") cold.claim(slot, runId);
      if (mode === "shutdown hold") {
        const active = database.authority.runtimeConfig.get();
        assert.ok(active);
        runs.holdAdmission({ commandId: randomUUID(), runtimeGeneration: active.generation, reason: "shutdown" });
      }
      throw refusal;
    }, assertReady: () => assert.fail("refused Preflight cannot be ready") } } });
  try {
    if (mode === "real claim" || mode === "shutdown hold") {
      await cold.workers.pool.start(workerPoolMember(spare));
      assert.equal(cold.workers.running(workflow), true);
      workerSlots.setPaused({ workerId: spare.workerId, paused: true, now });
      assert.equal(cold.workers.running(workflow), false);
    } else {
      await cold.workers.pool.start(workerPoolMember(slot));
      if (mode === "paused slot" || mode === "paused idle exit") workerSlots.setPaused({ workerId: slot.workerId, paused: true, now });
      if (mode === "paused idle exit") await cold.workers.seam.direct(slot.workerId, "pause");
      if (mode === "pause during Preflight" || mode === "stopped during Preflight" || mode === "stop after refusal") {
        cold.children[0]?.emit({ kind: "worker-activity", activity: { state: "busy", runId } });
      }
    }
    if (mode === "paused idle exit") {
      await cold.expire([slot]);
      await vi.waitFor(() => assert.equal(cold.failures.length, 1));
      const failure = cold.failures[0];
      assert.ok(failure?.cause instanceof Error && failure.cause.cause === refusal);
      assert.equal(supervisorFaultMessage(failure), PARKED_START_FAILURE);
    } else await assert.rejects(cold.workers.ensureRunning(workflow), error => {
      const parked = !["real claim", "shutdown hold", "stop after refusal"].includes(mode);
      return error instanceof Error && (parked ? supervisorFaultMessage(error) === PARKED_START_FAILURE && error.cause instanceof Error && error.cause.cause === refusal
        : error.cause === refusal && supervisorFaultMessage(error) === undefined);
    });
    if (mode === "stop after refusal") {
      assert.deepEqual(runs.get(runId), queued);
      assert.deepEqual(writes.parkedIntent(database), requested);
      await cold.workers.seam.stop(slot.workerId, "operator");
      assert.equal(cold.children.length, 1);
    }
    const after = runs.get(runId);
    const restoreId = lifecycleCommandId("held-write-recheck", { runId, version: queued.version });
    if (mode === "real claim" || mode === "shutdown hold") {
      assert.equal(after?.lifecycle.state, mode === "real claim" ? "claimed" : "queued");
      assert.deepEqual(writes.parkedIntent(database), requested);
      assert.equal(lifecycleJournal.getCommand(restoreId), undefined);
    } else {
      assert.deepEqual(after?.lifecycle, parked.lifecycle);
      assert.equal(after?.version, queued.version + 1);
      assert.equal(after?.claimGeneration, queued.claimGeneration);
      assert.deepEqual(writes.parkedIntent(database), { ...intent, version: intent.version + 2, updatedAt: now });
      assert.ok(lifecycleJournal.findAuditByCommand(restoreId));
    }
    assert.deepEqual(commandAudits.findByCommand(request.commandId), audit);
    assert.deepEqual(lifecycleJournal.findAuditByCommand(continuationId), continuation);
    assert.deepEqual(world.events, events);
  } finally { await cold.close(); }
}, 15_000);
