import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, describe, it, vi } from "vitest";
import { createDashboardPoolTestWorld } from "../../../support/helpers/backend/dashboard-pool-world.js";
import { createDelegationExecutionWorld } from "../../../support/helpers/backend/delegation-execution-world.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { scriptedWorkerSpawner, type ScriptedWorkerChild } from "../../../support/helpers/backend/fake-worker-port.js";
import { ManualScheduler } from "../../../support/helpers/phase1f-executor-harness.js";
import { childWaitModules } from "../../../support/fixtures/child-execution-workflows.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID, WRITE_FIXTURE_WORKFLOW_ID, writeFixtureDescriptor, writeFixtureSaveDescriptor } from "../../../support/fixtures/write-sequencer-fixtures.js";
import { COMMAND_FIXTURES } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { composeWorkerPool } from "../../../../src/backend/app/composition/dashboard/worker-process.js";
import { createDashboardCommandService } from "../../../../src/backend/runs/commands/command-service.js";
import { createOperatorCommandIngress } from "../../../../src/backend/runs/commands/operator-command-ingress.js";
import { createRunWorkerCapacity, RunWorkerStartupError } from "../../../../src/backend/runs/commands/run-worker-capacity.js";
import { reconcileExitedWorker } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { requireStoppedPool, WORKER_IDLE_TIMEOUT_MS } from "../../../../src/backend/runtime/workers/worker-pool.js";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { DESCRIPTORS } from "../../../../src/backend/app/registries/workflow-registry.js";
import { stoppedWorkerToasts } from "../../../../src/dashboard/app/commands/worker-startup-toast.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { CommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { workerPoolMember } from "../../../../src/models/run/worker-slot.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { descriptorRuntimeNodes } from "../../../../src/workflow-kit/workflow.js";
import type { ControlHarness } from "../../../support/helpers/backend/dashboard-pool-world.js";

const { WORKFLOW, WORKER_1, openControlHarness, dashboardLaunch, launchCommands, planWorkers, nextCommandId, envelope, memberTarget, view, cleanup } = createDashboardPoolTestWorld();
afterEach(cleanup);

const blockedJoin = childWaitModules("blocked");
const delegationWorld = createDelegationExecutionWorld(blockedJoin);
afterEach(delegationWorld.cleanup);
const writes = createParkedWriteRoundTripTestWorld();
afterEach(writes.cleanup);

async function delegatedFixture(workflows: ReturnType<typeof childWaitModules>, mode: "ok" | "fail") {
  const f = await delegationWorld.fixture(undefined, mode, workflows), { database, clock, execution, profile, run } = f;
  const home = run.envelope.workflow;
  assert.equal((await execution.step(run, delegationWorld.SIGNAL)).outcome.state, "yielded-delegation");
  assert.equal((await execution.step(run, delegationWorld.SIGNAL)).outcome.state, "yielded-delegation");
  const [middle] = database.authority.runs.listChildren(run.envelope.runId); assert.ok(middle);
  const [leaf] = database.authority.runs.listChildren(middle.envelope.runId); assert.ok(leaf);
  const [slot] = database.authority.workerSlots.active(home); assert.ok(slot);
  const scheduler = new ManualScheduler(clock), children: ScriptedWorkerChild[] = [], failures: Error[] = [];
  const workers = composeWorkerPool({
    admission: profile.admission, sessionGeneration: profile.machine.readProfileRegistry().sessionGeneration,
    profileRoot: join(f.stateRoot, "browsers"), database, clock, scheduler, maxWorkers: 1, ids: { uuid: randomUUID },
    launch: { command: process.execPath, cwd: profile.workspace, prefixArgs: [], environment: {} },
    spawn: scriptedWorkerSpawner(children), onFault: error => { failures.push(error); },
    settleExit: member => reconcileExitedWorker({ machine: profile.machine, admission: profile.admission, database,
      lifecycle: execution.lifecycle, clock, lock: profile.lifetime, workerId: member.workerId }),
  });
  const capacity = createRunWorkerCapacity({ kernel: execution.kernel, authority: database.authority,
    nextRosterSize: workers.nextRosterSize, ensureRunning: workers.ensureRunning,
    own: workers.own, reportDetachedFailure: error => { failures.push(error); }, startupPendingChanged: () => {} });
  const commands = createDashboardCommandService({ kernel: execution.kernel, startWorkerCapacity: capacity,
    projection: { ingestAuthority() {}, refreshRun() {} } });
  const envelope = () => ({ commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard" });
  const expire = async () => {
    assert.equal(database.authority.runs.get(run.envelope.runId)?.lifecycle.state, "queued");
    assert.notEqual(database.authority.dependencies.readiness(run.envelope.runId, "join").state, "ready");
    await workers.seam.start(workerPoolMember(slot));
    clock.advanceMonotonic(WORKER_IDLE_TIMEOUT_MS);
    const deadline = scheduler.pending().find(entry => entry.deadlineMonotonicMs === clock.monotonicMs()); assert.ok(deadline);
    deadline.fire();
    await vi.waitFor(() => assert.equal(workers.pool.snapshot()[0]?.exit?.settlement, "settled"));
    const exit = workers.pool.snapshot()[0]?.exit;
    assert.ok(exit?.outcome === "stopped" && exit.reason === "idle");
    assert.equal(children.length, 1);
  };
  const claim = (runId: string) => {
    assert.deepEqual(children.map(child => child.workerId), [slot.workerId, slot.workerId]);
    assert.deepEqual(database.authority.workerSlots.active(leaf.envelope.workflow), []);
    assert.deepEqual(failures, []);
    const outcome = execution.lifecycle.claimNext({ commandId: randomUUID(), workflow: home, workerId: slot.workerId,
      runtimeConfig: selectRunRuntime(database.authority) });
    assert.ok(outcome.state === "applied" && outcome.run.envelope.runId === runId, JSON.stringify(outcome));
    assert.equal(database.authority.runs.get(runId)?.lifecycle.state, "claimed");
  };
  const close = async () => { requireStoppedPool(await workers.pool.stopAll("shutdown")); };
  return { ...f, commands, envelope, middle, leaf, expire, claim, close, children, failures };
}

describe("cold capacity after a command commits", () => {
  const arms = ["start-run", "resume", "retry", "resume-worker", "cancel", "recover-run", "resolve-gate",
    "resolve-workbook-reference-row", "enqueue-intake-manifest", "recheck-write", "resolve-write-absent", "fail-read-back"] as const;

  it.each(arms)("%s wakes an expired worker and allows its durable claim", async type => {
    if (type === "cancel") {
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
      return;
    }

    if (type === "recheck-write" || type === "resolve-write-absent" || type === "fail-read-back") {
      const markFailed = type === "fail-read-back";
      const descriptor = markFailed ? writeFixtureSaveDescriptor : writeFixtureDescriptor;
      const { clock, database, kernel, park, profile, world } = await writes.roundTrip(descriptor, undefined, descriptor);
      if (markFailed) world.verifyResults.push({ state: "unknown", reason: "Read unavailable", observedAt: WRITE_FIXTURE_NOW });
      await park(!markFailed);
      const run = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
      const [slot] = database.authority.workerSlots.active(WRITE_FIXTURE_WORKFLOW_ID);
      assert.ok(run?.lifecycle.state === "parked-write" && slot);
      const intent = writes.parkedIntent(database), lifecycle = testRunService(database, clock);
      const request = writes.resolutionCommand(type, { runId: run.envelope.runId, expectedVersion: run.version,
        writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
      const scheduler = new ManualScheduler(clock), children: ScriptedWorkerChild[] = [], faults: Error[] = [];
      const workers = composeWorkerPool({
        admission: profile.admission, sessionGeneration: profile.machine.readProfileRegistry().sessionGeneration,
        profileRoot: join(profile.stateRoot, "browsers"), database, clock, scheduler, maxWorkers: 1, ids: { uuid: randomUUID },
        launch: { command: process.execPath, cwd: profile.workspace, prefixArgs: [], environment: {} },
        spawn: scriptedWorkerSpawner(children), onFault: error => { faults.push(error); },
        settleExit: member => reconcileExitedWorker({ machine: profile.machine, admission: profile.admission, database,
          lifecycle, clock, lock: profile.lifetime, workerId: member.workerId }),
      });
      const capacity = createRunWorkerCapacity({ kernel, authority: database.authority,
        nextRosterSize: workers.nextRosterSize, ensureRunning: workers.ensureRunning,
        own: workers.own, reportDetachedFailure: error => { faults.push(error); }, startupPendingChanged: () => {} });
      const commands = createDashboardCommandService({ kernel, startWorkerCapacity: capacity,
        projection: { ingestAuthority() {}, refreshRun() {} } });
      try {
        await workers.seam.start(workerPoolMember(slot));
        clock.advanceMonotonic(WORKER_IDLE_TIMEOUT_MS);
        const deadline = scheduler.pending().find(entry => entry.deadlineMonotonicMs === clock.monotonicMs());
        assert.ok(deadline);
        deadline.fire();
        await vi.waitFor(() => assert.equal(workers.pool.snapshot()[0]?.exit?.settlement, "settled"));
        const exit = workers.pool.snapshot()[0]?.exit;
        assert.ok(exit?.outcome === "stopped" && exit.reason === "idle");
        assert.equal(children.length, 1);
        assert.equal((await commands.submit(request)).state, "applied");
        assert.equal(database.authority.runs.get(run.envelope.runId)?.lifecycle.state, "queued");
        await vi.waitFor(() => assert.equal(workers.pool.snapshot()[0]?.state, "running"));
        assert.deepEqual(children.map(child => child.workerId), [slot.workerId, slot.workerId]);
        const claimed = lifecycle.claimNext({ commandId: randomUUID(), workflow: slot.workflow, workerId: slot.workerId,
          runtimeConfig: selectRunRuntime(database.authority) });
        assert.ok(claimed.state === "applied" && claimed.run.envelope.runId === run.envelope.runId, JSON.stringify(claimed));
        assert.deepEqual(faults, []);
      } finally { requireStoppedPool(await workers.pool.stopAll("shutdown")); }
      return;
    }

    const h = await openControlHarness({}, undefined, { maxWorkers: 1 });
    await planWorkers(h, 1);
    await vi.waitFor(() => assert.equal(view(h).state, "running"));
    const runCommand = (type: "pause" | "cancel" | "resume" | "retry", runId: string) => ({
      ...envelope(h), family: "run", type, target: { runId, expectedVersion: h.database.authority.runs.get(runId)?.version },
    });
    let source: string | undefined;
    if (type === "resume" || type === "retry" || type === "resume-worker") {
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
    h.clock.advanceMonotonic(WORKER_IDLE_TIMEOUT_MS);
    const deadline = h.scheduler.pending().find(entry => entry.deadlineMonotonicMs === h.clock.monotonicMs());
    assert.ok(deadline);
    deadline.fire();
    await waitForWorkerExit(h);
    const exit = view(h).exit;
    assert.ok(exit?.outcome === "stopped" && exit.reason === "idle");
    assert.equal(h.children.length, 1);

    const commands = launchCommands(h);
    const result = await (async () => {
      if (type === "start-run") return commands.submit(dashboardLaunch(h).request);
      if (type === "resume-worker") return commands.submit({ ...envelope(h), type, target: memberTarget(h) });
      if (type === "resume" || type === "retry") {
        assert.ok(source);
        return commands.submit(runCommand(type, source));
      }
      const start = dashboardLaunch(h).request;
      const fixture = COMMAND_FIXTURES.map(input => CommandRequestSchema.parse(input)).find(input => input.type === type);
      assert.ok(fixture);
      // Exercise publication against a real queue commit. Kernel tests own each arm's domain transition.
      const committed = await h.kernel.executeStart(start);
      commands.publish({ ...fixture, commandId: start.commandId, requestedAt: start.requestedAt }, committed);
      return committed;
    })();
    assert.ok(result.state === "applied", JSON.stringify(result));
    const run = result.affectedTargets.find(target => target.family === "run");
    assert.ok(run?.family === "run");
    const runId = type === "retry" ? result.affectedTargets.flatMap(target => target.family === "run" ? [target.runId] : [])
      .find(id => h.database.authority.runs.get(id)?.envelope.retryOf === source) : run.runId;
    assert.ok(runId);
    assert.equal(h.database.authority.runs.get(runId)?.lifecycle.state, "queued");
    await vi.waitFor(() => assert.equal(view(h).state, "running"));
    assert.deepEqual(h.children.map(child => child.workerId), [WORKER_1, WORKER_1]);
    const claimed = h.lifecycle.claimNext({ commandId: randomUUID(), workflow: WORKFLOW, workerId: WORKER_1,
      runtimeConfig: selectRunRuntime(h.database.authority) });
    assert.ok(claimed.state === "applied" && claimed.run.envelope.runId === runId, JSON.stringify(claimed));
    assert.deepEqual(h.detachedStartupFailures, []);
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

  it("expires the idle worker while a join waits for approval and wakes its home when the gate resolves", async () => {
    const workflows = childWaitModules("gate"), f = await delegatedFixture(workflows, "ok");
    try {
      assert.equal((await f.execution.step(f.run, delegationWorld.SIGNAL)).outcome.state, "parked-gate");
      const leaf = f.database.authority.runs.get(f.leaf.envelope.runId); assert.ok(leaf?.lifecycle.state === "parked-gate");
      await f.expire();
      const gate = descriptorRuntimeNodes(workflows.leaf.descriptor).find(node => node.kind === "gate"); assert.ok(gate?.kind === "gate");
      const result = await f.commands.submit({ ...f.envelope(), family: "gate", type: "resolve-gate",
        target: { runId: leaf.envelope.runId, expectedVersion: leaf.version, gateId: leaf.lifecycle.gateId },
        payload: { result: { schemaHash: deriveSchemaHash(gate.result, "output"), value: { approved: true } } } });
      assert.equal(result.state, "applied", JSON.stringify(result));
      await vi.waitFor(() => assert.equal(f.children.length, 2));
      f.claim(leaf.envelope.runId);
      assert.deepEqual(f.failures, []);
    } finally { await f.close(); }
  });
});

function waitForWorkerExit(h: ControlHarness) {
  return vi.waitFor(() => {
    const worker = view(h);
    assert.equal(worker.state, "exited");
    assert.equal(worker.exit?.settlement, "settled", "worker exit did not settle");
  }, { timeout: 5_000 });
}

function waitForStartupSettled(h: ControlHarness, after = 0) {
  return vi.waitFor(() => {
    assert.ok(h.startupPending.length > after, "detached worker startup was not observed");
    assert.equal(h.startupPending.at(-1), false, "detached worker startup did not settle");
  }, { timeout: 5_000 });
}

async function replyWhileStartupHeld(h: ControlHarness, commands: ReturnType<typeof launchCommands>, request: ReturnType<typeof dashboardLaunch>["request"]) {
  const submitted = commands.submit(request);
  let settled = false;
  void submitted.then(() => { settled = true; }, () => { settled = true; });
  await vi.waitFor(() => assert.ok(settled, "Start's reply waited for worker startup"), { timeout: 5_000 });
  const reply = await submitted;
  await vi.waitFor(() => assert.equal(commands.startupPending(WORKFLOW), true, "worker startup did not reach its held state after Start replied"), { timeout: 5_000 });
  assert.equal(h.detachedStartupFailures.length, 0);
  return reply;
}

/** What the dashboard serves for the fixture workflow: its worker cards, its queued rows' no-worker flag, and the sticky queued-run notices. */
function served(h: ControlHarness, startupPending: (workflowId: string) => boolean) {
  const projection = createOperatorProjection({ database: h.database, reader: h.lifecycle, workerMembers: () => h.workers.pool.snapshot(), workerStartupPending: startupPending,
    descriptors: { resolve: workflowId => DESCRIPTORS.find(descriptor => descriptor.id === workflowId) },
    stateRoot: h.stateRoot, clock: h.clock, appVersion: "0.1.0", descriptorSetHash: FingerprintSchema.parse("a".repeat(64)),
    ledger: { foldActivityRange: () => { throw new Error("unrequested activity"); } } });
  const day = projection.buildDashboardDayWire(h.clock.now().toISOString().slice(0, 10));
  return { cards: day.workerCards.map(card => card.state), notStarting: day.queueSurfaces.flatMap(row => row.status === "queued" && row.notStarting !== undefined ? [row.notStarting.code] : []),
    notices: stoppedWorkerToasts(day, workflowId => workflowId).length };
}

describe("automatic Run capacity", () => {
  it("starts exactly one worker for a run with no member and replays without another", async () => {
    const h = await openControlHarness({}, undefined, { maxWorkers: 1 });
    const { request } = dashboardLaunch(h, "10873690", { items: 2 });
    assert.equal((await launchCommands(h).submit(request)).state, "applied");
    await waitForStartupSettled(h);
    assert.equal(h.children.length, 1);
    assert.equal(h.database.authority.workerPools.get(WORKFLOW)?.desiredWorkers, 1);
    assert.equal((await launchCommands(h).submit(request)).state, "already-applied");
    assert.equal(h.children.length, 1);
    assert.equal(h.database.authority.workerSlots.active(WORKFLOW).length, 1);
  });

  it("creates no workers for a preview plan", async () => {
    const h = await openControlHarness(); const { request } = dashboardLaunch(h, "10873690");
    const plan = h.database.authority.startPlans.get(request.target.startPlanId); assert.ok(plan);
    const preview = { ...plan, startPlanId: nextCommandId(), shape: "preview" };
    h.database.authority.startPlans.create(preview);
    const result = await launchCommands(h).submit({ ...request, target: { ...request.target, startPlanId: preview.startPlanId } });
    assert.equal(result.state, "applied");
    assert.equal(h.children.length, 0);
    assert.equal(h.database.authority.workerSlots.active(WORKFLOW).length, 0);
  });

  it("uses every running member without adding another", async () => {
    const h = await openControlHarness();
    await planWorkers(h, 2);
    await vi.waitFor(() => assert.equal(h.workers.pool.snapshot().filter(member => member.state === "running").length, 2));
    assert.equal((await launchCommands(h).submit(dashboardLaunch(h).request)).state, "applied");
    await waitForStartupSettled(h);
    assert.equal(h.children.length, 2);
    assert.equal(h.database.authority.workerPools.get(WORKFLOW)?.desiredWorkers, 2);
    assert.deepEqual(h.detachedStartupFailures, []);
  });

  it("replaces a crashed sole member once without expanding the pool", async () => {
    const h = await openControlHarness();
    await planWorkers(h, 1);
    await vi.waitFor(() => assert.equal(view(h).state, "running"));
    h.children[0]?.exit(null, "SIGKILL"); await waitForWorkerExit(h);
    assert.equal(view(h).state, "exited");
    assert.equal((await launchCommands(h).submit(dashboardLaunch(h).request)).state, "applied");
    await waitForStartupSettled(h);
    assert.equal(h.children.length, 2);
    assert.equal(view(h, WORKER_1).state, "running");
    assert.equal(h.database.authority.workerPools.get(WORKFLOW)?.desiredWorkers, 1);
  });

  it("respawns the stopped sole member when a run is resumed, and the resumed run is queued for it", async () => {
    const h = await openControlHarness();
    const { request } = dashboardLaunch(h);
    const started = await launchCommands(h).submit(request); assert.ok(started.state === "applied"); await waitForStartupSettled(h);
    const run = started.affectedTargets.find(target => target.family === "run"); assert.ok(run?.family === "run");
    const runCommand = (type: "pause" | "resume") => ({ commandId: nextCommandId(), requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator",
      source: "dashboard", family: "run", type, target: { runId: run.runId, expectedVersion: h.database.authority.runs.get(run.runId)?.version ?? 0 } });
    assert.equal((await launchCommands(h).submit(runCommand("pause"))).state, "applied");
    h.children[0]?.exit(0, null); await waitForWorkerExit(h);
    assert.equal(view(h).state, "exited");
    const beforeResume = h.startupPending.length;
    const resumed = await launchCommands(h).submit(runCommand("resume")); await waitForStartupSettled(h, beforeResume);
    assert.equal(resumed.state, "applied");
    assert.equal(resumed.state === "applied" ? resumed.workerStartup : "unexpected", undefined);
    assert.equal(h.children.length, 2);
    assert.equal(h.database.authority.workerPools.get(WORKFLOW)?.desiredWorkers, 1);
    await vi.waitFor(() => assert.equal(view(h, WORKER_1).state, "running"));
    const current = h.database.authority.runs.get(run.runId);
    assert.equal(current?.lifecycle.state, "queued");
    assert.equal(current?.pause, undefined);
  });

  it("respawns the stopped sole member once when a bulk Resume re-queues its runs", async () => {
    const h = await openControlHarness({}, undefined, { maxWorkers: 1 });
    const { request } = dashboardLaunch(h, "10873690", { items: 2 });
    const started = await launchCommands(h).submit(request); assert.ok(started.state === "applied"); await waitForStartupSettled(h);
    const runIds = started.affectedTargets.flatMap(target => target.family === "run" ? [target.runId] : []);
    assert.equal(runIds.length, 2);
    const bulk = (type: "pause" | "resume") => { const bulkCommandId = nextCommandId(); return { commandId: bulkCommandId, bulkCommandId,
      requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard", family: "run", type, mode: "best-effort",
      targets: runIds.map(runId => ({ runId, expectedVersion: h.database.authority.runs.get(runId)?.version ?? 0 })) }; };
    const commands = launchCommands(h);
    const ingress = createOperatorCommandIngress({ clock: h.clock, journal: h.database.authority.commands, protectedCommandAcceptedAt: () => undefined,
      bulkAcceptances: { withTransaction: work => h.database.withAuthorityTransaction(repositories => work({ get: repositories.commands.getBulk, insert: repositories.commands.acceptBulk })) },
      resolveIdentityGateAnswer: () => { throw new Error("a bulk run command must not resolve an identity answer"); },
      resolveGateArmAnswer: () => { throw new Error("a bulk run command must not resolve a gate-arm answer"); } });
    const executeBulk = (body: unknown) => ingress.executeBulk(body, accepted => commands.executeBulk(accepted));
    const paused = await executeBulk(bulk("pause"));
    assert.ok(paused.state === "vector" && paused.results.every(result => result.outcome === "applied"));
    h.children[0]?.exit(0, null); await waitForWorkerExit(h);
    const beforeResume = h.startupPending.length;
    const resumed = await executeBulk(bulk("resume")); await waitForStartupSettled(h, beforeResume);
    assert.ok(resumed.state === "vector");
    assert.deepEqual(resumed.results.map(result => result.outcome === "applied" && result.workerStartup === undefined), [true, true]);
    assert.equal(h.children.length, 2);
    assert.equal(h.database.authority.workerPools.get(WORKFLOW)?.desiredWorkers, 1);
  });

  for (const path of ["no worker slot", "a slot whose member is not live"] as const) {
    it(`replies to Start once the run is created while the worker for ${path} is still starting`, async () => {
      const h = await openControlHarness({ ready: false });
      if (path === "a slot whose member is not live") {
        const planned = planWorkers(h, 1);
        await vi.waitFor(() => assert.equal(h.children.length, 1));
        h.children[0]?.ready(); await planned;
        h.children[0]?.exit(null, "SIGKILL"); await waitForWorkerExit(h);
      }
      const before = h.children.length;
      const reply = await replyWhileStartupHeld(h, launchCommands(h), dashboardLaunch(h).request);
      assert.ok(reply !== undefined, "Start's reply waited for the worker's ready message");
      assert.ok(reply.state === "applied", JSON.stringify(reply));
      assert.equal(reply.workerStartup, undefined);
      assert.equal(h.database.authority.runs.listByWorkflow(WORKFLOW).filter(run => run.lifecycle.state === "queued").length, 1);
      await vi.waitFor(() => assert.equal(h.children.length, before + 1));
      assert.equal(view(h).state, "starting");
      h.children.at(-1)?.ready(); await waitForStartupSettled(h);
      assert.equal(view(h).state, "running");
      assert.deepEqual(h.faults, []);
    });
  }

  it("reports a member that never becomes ready once, after Start has replied, and shows it failed on its card", async () => {
    const h = await openControlHarness({ ready: false });
    const reply = await replyWhileStartupHeld(h, launchCommands(h), dashboardLaunch(h).request);
    assert.ok(reply?.state === "applied" && reply.workerStartup === undefined, JSON.stringify(reply));
    await vi.waitFor(() => assert.equal(h.children.length, 1));
    assert.equal(h.detachedStartupFailures.length, 0);
    h.clock.advanceMonotonic(60_000);
    for (const entry of h.scheduler.pending()) entry.fire();
    await vi.waitFor(() => assert.deepEqual(h.children[0]?.kills, ["SIGKILL"]));
    h.children[0]?.exit(null, "SIGKILL"); await waitForStartupSettled(h);
    assert.deepEqual(h.children[0]?.kills, ["SIGKILL"]);
    assert.deepEqual(h.faults.map(fault => "code" in fault ? fault.code : fault.message), ["WORKER_START_TIMED_OUT"]);
    assert.equal(view(h).state, "exited");
    assert.deepEqual(h.detachedStartupFailures.map(error => error instanceof RunWorkerStartupError ? [error.failure.state, error.failure.detail] : error),
      [["refused", "the planned worker did not start"]]);
    assert.equal(h.database.authority.runs.listByWorkflow(WORKFLOW)[0]?.lifecycle.state, "queued");
  });

  it("keeps a second Start's reply off the first Start's worker startup, and starts one worker for both", async () => {
    const h = await openControlHarness({ ready: false }, undefined, { maxWorkers: 1 });
    const commands = launchCommands(h);
    const first = await replyWhileStartupHeld(h, commands, dashboardLaunch(h, "10873690").request);
    const second = await replyWhileStartupHeld(h, commands, dashboardLaunch(h, "10873691").request);
    assert.deepEqual([first?.state, second?.state], ["applied", "applied"]);
    assert.equal(h.children.length, 1);
    h.children[0]?.ready(); await waitForStartupSettled(h);
    assert.equal(h.children.length, 1);
    assert.equal(h.database.authority.workerSlots.active(WORKFLOW).length, 1);
    assert.deepEqual([h.faults, h.detachedStartupFailures], [[], []]);
  });

  it("serves a first Start's pending worker as starting, with no queued-run notice, until it runs", async () => {
    const h = await openControlHarness({}, undefined, { holdPreflight: true });
    const commands = launchCommands(h);
    const reply = await replyWhileStartupHeld(h, commands, dashboardLaunch(h).request);
    assert.equal(reply?.state, "applied");
    await vi.waitFor(() => assert.equal(h.preflight.entered(), 1));
    assert.deepEqual(served(h, commands.startupPending), { cards: ["starting"], notStarting: [], notices: 0 });
    h.preflight.release(); await waitForStartupSettled(h);
    assert.deepEqual(served(h, commands.startupPending), { cards: ["idle"], notStarting: [], notices: 0 });
    assert.deepEqual([h.startupPending, h.faults, h.detachedStartupFailures], [[true, false], [], []]);
  });

  it("serves a restarted worker as starting until its startup fails, then raises the queued-run notice once", async () => {
    const h = await openControlHarness({ ready: false }, undefined, { holdPreflight: true });
    const planned = planWorkers(h, 1);
    await vi.waitFor(() => assert.equal(h.preflight.entered(), 1));
    h.preflight.release(); await vi.waitFor(() => assert.equal(h.children.length, 1));
    h.children[0]?.ready(); await planned;
    h.children[0]?.exit(null, "SIGKILL"); await waitForWorkerExit(h);
    const commands = launchCommands(h);
    const reply = await replyWhileStartupHeld(h, commands, dashboardLaunch(h).request);
    assert.equal(reply?.state, "applied");
    await vi.waitFor(() => assert.equal(h.preflight.entered(), 2));
    const phases = [served(h, commands.startupPending)];
    h.preflight.release(); await vi.waitFor(() => assert.equal(h.children.length, 2));
    phases.push(served(h, commands.startupPending));
    h.clock.advanceMonotonic(60_000);
    for (const entry of h.scheduler.pending()) entry.fire();
    await vi.waitFor(() => assert.deepEqual(h.children[1]?.kills, ["SIGKILL"]));
    h.children[1]?.exit(null, "SIGKILL"); await waitForStartupSettled(h);
    phases.push(served(h, commands.startupPending));
    assert.deepEqual(phases, [{ cards: ["starting"], notStarting: [], notices: 0 }, { cards: ["starting"], notStarting: [], notices: 0 },
      { cards: ["failed"], notStarting: ["NO_WORKER"], notices: 1 }]);
    assert.equal(h.detachedStartupFailures.length, 1);
  });

  it("closes a pending worker preflight when the pool stops after Start, and settles the detached startup before the stop returns", async () => {
    const h = await openControlHarness({}, undefined, { holdPreflight: true });
    const commands = launchCommands(h);
    const reply = await replyWhileStartupHeld(h, commands, dashboardLaunch(h).request);
    assert.equal(reply?.state, "applied");
    await vi.waitFor(() => assert.equal(h.preflight.entered(), 1));
    await h.workers.pool.stopAll("shutdown");
    assert.deepEqual(h.detachedStartupFailures.map(error => error instanceof RunWorkerStartupError ? error.failure.state : error), ["refused"]);
    assert.equal(h.startupPending.at(-1), false);
    h.preflight.release();
    assert.equal(h.children.length, 0, "no member starts once the pool has stopped");
    assert.equal(h.database.authority.runs.listByWorkflow(WORKFLOW)[0]?.lifecycle.state, "queued");
  });
});
