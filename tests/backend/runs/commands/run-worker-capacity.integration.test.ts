import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, describe, it, vi } from "vitest";
import { createDashboardPoolTestWorld } from "../../../support/helpers/backend/dashboard-pool-world.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { ManualScheduler } from "../../../support/helpers/phase1f-executor-harness.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_RUN_ID, WRITE_FIXTURE_WORKFLOW_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { writeFixtureDescriptor } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { createOperatorCommandIngress } from "../../../../src/backend/runs/commands/operator-command-ingress.js";
import { createRunWorkerCapacity, RunWorkerStartupError } from "../../../../src/backend/runs/commands/run-worker-capacity.js";
import { createDashboardCommandService } from "../../../../src/backend/runs/commands/command-service.js";
import { lifecycleCommandId } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { composeWorkerPool } from "../../../../src/backend/app/composition/dashboard/worker-process.js";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { DESCRIPTORS } from "../../../../src/backend/app/registries/workflow-registry.js";
import { requireStoppedPool } from "../../../../src/backend/runtime/workers/worker-pool.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { stoppedWorkerToasts } from "../../../../src/dashboard/app/commands/worker-startup-toast.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { PreflightAdmissionScopeSchema } from "../../../../src/rules/preflight/preflight-admission.js";
import type { ControlHarness } from "../../../support/helpers/backend/dashboard-pool-world.js";

const { WORKFLOW, WORKER_1, openControlHarness, dashboardLaunch, launchCommands, planWorkers, nextCommandId, view, waitForWorkerExit, cleanup } = createDashboardPoolTestWorld();
afterEach(cleanup);
const writes = createParkedWriteRoundTripTestWorld();
afterEach(writes.cleanup);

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

function spawnFailCapacity(f: Awaited<ReturnType<typeof writes.roundTrip>>, onPrepare: () => void) {
  const { database, clock, profile, kernel } = f;
  const lock = profile.admission.lifetime;
  assert.ok(lock instanceof RuntimeLifetimeLock);
  const spawnFailed = new Error("spawn-failed"), detached: Error[] = [];
  const active = database.authority.runtimeConfig.get();
  assert.ok(active);
  const lifecycle = testRunService(database, clock);
  const workers = composeWorkerPool({
    admission: profile.admission, sessionGeneration: profile.machine.readProfileRegistry().sessionGeneration,
    profileRoot: join(profile.stateRoot, "browsers"), database, clock, scheduler: new ManualScheduler(clock), maxWorkers: 1,
    ids: { uuid: randomUUID }, lifecycle, launch: { command: process.execPath, cwd: profile.workspace, prefixArgs: [], environment: {} },
    spawn: () => { throw spawnFailed; }, onFault: () => undefined, settleExit: () => undefined,
    preflight: {
      currentScope: () => PreflightAdmissionScopeSchema.parse({
        configSnapshotId: active.configSnapshotId, configFingerprint: active.configFingerprint,
        descriptorFingerprint: writeFixtureDescriptor.contractFingerprint, requestedCapabilities: ["executor.run"],
      }),
      admission: { async prepare() { onPrepare(); }, assertReady() {} },
    },
  });
  const capacity = createRunWorkerCapacity({ kernel, authority: database.authority, nextRosterSize: workers.nextRosterSize,
    ensureRunning: workers.ensureRunning, own: workers.own, reportDetachedFailure: error => { detached.push(error); },
    startupPendingChanged: () => {} });
  return {
    spawnFailed, detached,
    commands: createDashboardCommandService({ kernel, startWorkerCapacity: capacity, projection: { ingestAuthority() {}, refreshRun() {} } }),
    close: async () => { requireStoppedPool(await workers.pool.stopAll("shutdown")); },
  };
}

it("restores the original parked check after cold Preflight when spawn rejects", async () => {
  const f = await writes.roundTrip();
  const { database, world } = f;
  await f.park();
  const { runs, writeAttempts, commandAudits, lifecycleJournal, timelineEvents, evidenceReceipts, runCheckpoints } = database.authority;
  const parked = runs.get(WRITE_FIXTURE_RUN_ID), intent = writes.parkedIntent(database);
  assert.ok(parked?.lifecycle.state === "parked-write" && intent.status === "parked");
  assert.ok(database.authority.workerSlots.active(WRITE_FIXTURE_WORKFLOW_ID)[0]);
  const request = writes.resolutionCommand("recheck-write", { runId: parked.envelope.runId, expectedVersion: parked.version,
    writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
  const continuationId = lifecycleCommandId("write-recheck", request.commandId);
  let preparations = 0;
  let backed: {
    version: number;
    attempts: ReturnType<typeof writeAttempts.listByIntent>;
    checkpoints: ReturnType<typeof runCheckpoints.listByRunAttempt>;
    audit: ReturnType<typeof commandAudits.findByCommand>;
    continuation: ReturnType<typeof lifecycleJournal.findAuditByCommand>;
    timeline: ReturnType<typeof timelineEvents.page>;
    receipts: ReturnType<typeof evidenceReceipts.listByRun>;
    receipt: ReturnType<typeof evidenceReceipts.findByRun>;
    events: typeof world.events;
  } | undefined;
  const cold = spawnFailCapacity(f, () => {
    preparations += 1;
    if (backed !== undefined) return;
    const queued = runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(queued?.lifecycle.state === "queued");
    const { workflow, itemId, runId, attempt } = queued.envelope;
    backed = {
      version: queued.version,
      attempts: writeAttempts.listByIntent(intent.writeIntentId),
      checkpoints: runCheckpoints.listByRunAttempt(workflow, itemId, runId, attempt),
      audit: commandAudits.findByCommand(request.commandId),
      continuation: lifecycleJournal.findAuditByCommand(continuationId),
      timeline: timelineEvents.page({ runId: WRITE_FIXTURE_RUN_ID }),
      receipts: evidenceReceipts.listByRun(WRITE_FIXTURE_RUN_ID),
      receipt: evidenceReceipts.findByRun(WRITE_FIXTURE_RUN_ID),
      events: [...world.events],
    };
  });
  try {
    assert.equal((await cold.commands.submit(request)).state, "applied");
    await vi.waitFor(() => assert.equal(cold.detached.length, 1));
    const failure = cold.detached[0];
    assert.ok(failure instanceof RunWorkerStartupError);
    assert.equal(failure.failure.state, "refused");
    assert.equal(failure.cause, cold.spawnFailed);
    assert.equal(preparations, 1);
    assert.ok(backed);
    assert.ok(backed.audit && backed.continuation);
    const restored = runs.get(parked.envelope.runId);
    assert.ok(restored?.lifecycle.state === "parked-write");
    assert.deepEqual(restored.lifecycle, parked.lifecycle);
    assert.equal(restored.version, backed.version + 1);
    assert.equal(restored.version, parked.version + 2);
    assert.equal(restored.claimGeneration, parked.claimGeneration);
    const released = writes.parkedIntent(database);
    assert.ok(released.status === "parked");
    assert.equal(released.generation, intent.generation);
    assert.equal(released.currentAttemptId, intent.currentAttemptId);
    assert.equal(released.recheck, undefined);
    assert.deepEqual(released.authorityReason, intent.authorityReason);
    assert.deepEqual(writeAttempts.listByIntent(intent.writeIntentId), backed.attempts);
    const { workflow, itemId, runId, attempt } = parked.envelope;
    assert.deepEqual(runCheckpoints.listByRunAttempt(workflow, itemId, runId, attempt), backed.checkpoints);
    assert.deepEqual(commandAudits.findByCommand(request.commandId), backed.audit);
    assert.deepEqual(lifecycleJournal.findAuditByCommand(continuationId), backed.continuation);
    assert.deepEqual(timelineEvents.page({ runId: WRITE_FIXTURE_RUN_ID }).filter(event => event.payload.kind === "write-parked"),
      backed.timeline.filter(event => event.payload.kind === "write-parked"));
    assert.deepEqual(evidenceReceipts.listByRun(WRITE_FIXTURE_RUN_ID), backed.receipts);
    assert.equal(evidenceReceipts.findByRun(WRITE_FIXTURE_RUN_ID), backed.receipt);
    assert.equal(backed.receipt, undefined);
    assert.deepEqual(world.events, backed.events);
    assert.equal((await cold.commands.submit(request)).state, "already-applied");
    assert.equal(preparations, 1);
    assert.deepEqual(runs.get(parked.envelope.runId), restored);
    const replayed = writes.parkedIntent(database);
    assert.ok(replayed.status === "parked");
    assert.equal(replayed.recheck, undefined);
  } finally { await cold.close(); }
}, 15_000);
