import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { editOpenStore, editStoredProof } from "../../../support/helpers/backend/stored-proof-edit.js";
import { syntheticDatabasePath } from "../../../support/helpers/synthetic-database-admission.js";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import { readStoredRunWorkflow } from "../../../../src/backend/runs/queries/stored-run-read.js";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { afterEach, describe, it, vi } from "vitest";
import { NOW as WRITE_TIME, LATER as COMMIT_TIME } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { commitOwnedWrite } from "../../../support/helpers/backend/worker-lifetime-world.js";
import { createDashboardPoolTestWorld } from "../../../support/helpers/backend/dashboard-pool-world.js";
import { createOperatorCommandIngress } from "../../../../src/backend/runs/commands/operator-command-ingress.js";
import { WORKER_IDLE_TIMEOUT_MS } from "../../../../src/backend/runtime/workers/worker-pool.js";
import { RunWorkerStartupError } from "../../../../src/backend/runs/commands/run-worker-capacity.js";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { DESCRIPTORS } from "../../../../src/backend/app/registries/workflow-registry.js";
import { stoppedWorkerToasts } from "../../../../src/dashboard/app/commands/worker-startup-toast.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import type { ControlHarness } from "../../../support/helpers/backend/dashboard-pool-world.js";

const { WORKFLOW, WORKER_1, openControlHarness, dashboardLaunch, envelope, memberTarget,
  launchCommands, planWorkers, nextCommandId, view, waitForWorkerExit, cleanup } = createDashboardPoolTestWorld();
afterEach(cleanup);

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

function servedDay(h: ControlHarness, startupPending: (workflowId: string) => boolean) {
  const projection = createOperatorProjection({ database: h.database, reader: h.lifecycle, workerMembers: () => h.workers.pool.snapshot(), workerStartupPending: startupPending,
    descriptors: { resolve: workflowId => DESCRIPTORS.find(descriptor => descriptor.id === workflowId) },
    stateRoot: h.stateRoot, clock: h.clock, appVersion: "0.1.0", descriptorSetHash: FingerprintSchema.parse("a".repeat(64)),
    ledger: { foldActivityRange: () => { throw new Error("unrequested activity"); } } });
  return projection.buildDashboardDayWire(h.clock.now().toISOString().slice(0, 10));
}

function served(h: ControlHarness, startupPending: (workflowId: string) => boolean) {
  const day = servedDay(h, startupPending);
  return { cards: day.workerCards.map(card => card.state), notStarting: day.queueSurfaces.flatMap(row => row.status === "queued" && row.notStarting !== undefined ? [row.notStarting.code] : []),
    notices: stoppedWorkerToasts(day, workflowId => workflowId).length };
}

function assertLaunchRetry(h: ControlHarness, run: RunRecord, request: ReturnType<typeof dashboardLaunch>["request"], startupPending: (id: string) => boolean) {
  const { runs } = h.database.authority;
  const row = servedDay(h, startupPending).queueSurfaces.find(candidate => candidate.runId === run.envelope.runId);
  assert.ok(row?.status === "interrupted" && row.failedLaunch && row.session.state === "present");
  assert.equal(row.cardLine, "The worker could not start");
  assert.deepEqual(row.session.origin, { kind: "start-plan", startPlanId: request.target.startPlanId, actorId: request.requestedBy });
  assert.deepEqual(row?.actions.filter(action => action.key === "retry-launch" || action.key === "rerun").map(action => action.key), ["retry-launch"]);
  const retry = { commandId: nextCommandId(), requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator",
    source: "run-detail", family: "run", type: "retry", target: { runId: run.envelope.runId, expectedVersion: run.version } };
  assert.equal(h.kernel.execute(retry).state, "applied");
  assert.equal(h.kernel.execute(retry).state, "already-applied");
  const successors = runs.listByWorkflow(WORKFLOW).filter(next => next.envelope.retryOf === run.envelope.runId);
  assert.equal(successors.length, 1);
  assert.equal(successors[0]?.lifecycle.state, "queued");
  assert.equal(successors[0]?.sessionId, run.sessionId);
  const prior = servedDay(h, startupPending).queueSurfaces.find(candidate => candidate.runId === run.envelope.runId);
  assert.equal(prior?.failedLaunch, true);
  assert.equal(prior?.actions.some(action => action.key === "retry-launch" || action.key === "rerun"), false);
  assert.deepEqual(runs.get(run.envelope.runId), run);
  assert.equal(h.kernel.execute({ ...retry, commandId: nextCommandId() }).state, "rejected");
  assert.equal(runs.listByWorkflow(WORKFLOW).length, 2);
}

async function failWorkerStartup(h: ControlHarness, failure: "setup" | "timeout" | "exit") {
  if (failure === "timeout") {
    h.clock.advanceMonotonic(60_000);
    for (const entry of h.scheduler.pending()) entry.fire();
    await vi.waitFor(() => assert.deepEqual(h.children[0]?.kills, ["SIGKILL"]));
  } else {
    if (failure === "setup") h.children[0]?.emit({ kind: "worker-setup-refused", code: "DUO_READY_CREDENTIAL_REQUIRED" });
    h.children[0]?.exit(1, null);
  }
}

async function assertRetainedOwner(mode: "changed" | "claimed" | "replacement", failure: "setup" | "timeout" | "exit") {
  const h = await openControlHarness({ ready: false });
  const commands = launchCommands(h);
  const { request } = dashboardLaunch(h);
  const reply = await replyWhileStartupHeld(h, commands, request);
  assert.equal(reply?.state, "applied");
  await vi.waitFor(() => assert.equal(h.children.length, 1));
  const { runs } = h.database.authority;
  const [run] = runs.listByWorkflow(WORKFLOW);
  assert.ok(run?.lifecycle.state === "queued");
  const runId = run.envelope.runId, now = h.clock.now().toISOString();
  const lifecycle = { state: "terminal", outcome: "interrupted", endedAt: now,
    launchFailure: { commandId: request.commandId, queuedVersion: 1, reason: "ready-timeout" } };
  assert.equal(h.lifecycle.transition({ commandId: nextCommandId(), runId, expectedVersion: 1, lifecycle }).state, "refused");
  assert.throws(() => runs.transition({ runId, expectedVersion: 1, lifecycle, now }), /launch-failure-authorization-required/u);
  if (mode === "changed") assert.equal(h.lifecycle.pause({ commandId: nextCommandId(), runId, expectedVersion: 1, origin: "operator" }).state, "applied");
  if (mode === "claimed") assert.equal(runs.claimNext({ workflow: WORKFLOW, workerId: WORKER_1, now }).state, "claimed");
  const current = runs.get(runId);
  await failWorkerStartup(h, failure);
  if (mode === "replacement") {
    await vi.waitFor(() => assert.equal(h.children.length, 2));
    assert.deepEqual(runs.get(runId), current);
    h.children[1]?.ready();
  }
  await waitForStartupSettled(h);
  const after = runs.get(runId);
  if (mode === "claimed") {
    assert.ok(after?.lifecycle.state === "terminal" && after.lifecycle.outcome === "failed");
    assert.equal(after.lifecycle.launchFailure, undefined);
    assert.equal(after.claimGeneration, 1);
  } else assert.deepEqual(after, current);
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
    const { request } = dashboardLaunch(h);
    const commands = launchCommands(h);
    const reply = await replyWhileStartupHeld(h, commands, request);
    assert.ok(reply?.state === "applied" && reply.workerStartup === undefined, JSON.stringify(reply));
    await vi.waitFor(() => assert.equal(h.children.length, 1));
    assert.equal(h.detachedStartupFailures.length, 0);
    assert.equal(h.database.authority.runs.listByWorkflow(WORKFLOW)[0]?.lifecycle.state, "queued");
    h.clock.advanceMonotonic(60_000);
    for (const entry of h.scheduler.pending()) entry.fire();
    await vi.waitFor(() => assert.deepEqual(h.children[0]?.kills, ["SIGKILL"]));
    h.children[0]?.exit(null, "SIGKILL"); await waitForStartupSettled(h);
    assert.deepEqual(h.children[0]?.kills, ["SIGKILL"]);
    assert.deepEqual(h.faults.map(fault => "code" in fault ? fault.code : fault.message), ["WORKER_START_TIMED_OUT"]);
    assert.equal(view(h).state, "exited");
    assert.deepEqual(h.detachedStartupFailures.map(error => error instanceof RunWorkerStartupError ? [error.failure.state, error.failure.detail] : error),
      [["refused", "the planned worker did not start"]]);
    const { runs, commandAudits } = h.database.authority;
    const [run] = runs.listByWorkflow(WORKFLOW);
    assert.ok(run?.lifecycle.state === "terminal");
    assert.equal(run.lifecycle.outcome, "interrupted");
    assert.deepEqual(run.lifecycle.launchFailure, { commandId: request.commandId, queuedVersion: 1, reason: "ready-timeout" });
    assert.equal(run.claimGeneration, 0);
    for (const patch of [{ startAt: "search-identity" }, { parent: { runId: nextCommandId(), tracePrefix: run.envelope.traceId, edgeId: "member" } }]) {
      assert.throws(() => RunRecordSchema.parse({ ...run, envelope: { ...run.envelope, ...patch } }), /failed launch must bind an unclaimed attempt/u);
    }
    assert.equal(run.completion, undefined);
    assert.equal(run.version, 2);
    assert.equal(h.lifecycle.requeue({ commandId: nextCommandId(), runId: run.envelope.runId, expectedVersion: run.version,
      cause: "recovery" }).state, "refused");
    assert.deepEqual(commandAudits.findByCommand(request.commandId)?.result, reply);
    assert.deepEqual(await commands.submit(request), { ...reply, state: "already-applied" });
    assert.equal(h.spawnRequests.length, 1);
    assert.deepEqual(runs.listByWorkflow(WORKFLOW), [run]);
    assertLaunchRetry(h, run, request, commands.startupPending);
  });

  it("keeps a reported Duo setup refusal queued when the worker exceeds its ready deadline", async () => {
    const h = await openControlHarness({ ready: false });
    const commands = launchCommands(h);
    const { request } = dashboardLaunch(h);
    const reply = await replyWhileStartupHeld(h, commands, request);
    assert.equal(reply.state, "applied");
    await vi.waitFor(() => assert.equal(h.children.length, 1));
    const [original] = h.database.authority.runs.listByWorkflow(WORKFLOW);
    assert.equal(original?.lifecycle.state, "queued");
    h.children[0]?.emit({ kind: "worker-setup-refused", code: "DUO_READY_CREDENTIAL_REQUIRED" });
    await failWorkerStartup(h, "timeout");
    await waitForStartupSettled(h);
    assert.equal(h.children.length, 1);
    assert.deepEqual(h.database.authority.runs.listByWorkflow(WORKFLOW), [original]);
    const exit = view(h).exit;
    assert.ok(exit?.outcome === "setup-refused" && exit.settlement === "settled");
    assert.equal(exit.failureCode, "DUO_READY_CREDENTIAL_REQUIRED");
    assert.deepEqual(served(h, commands.startupPending).notStarting, ["DUO_READY_CREDENTIAL_REQUIRED"]);
    assert.equal(h.spawnRequests.length, 1);
    const { workerSlots, commandAudits, runs } = h.database.authority;
    const before = h.startupPending.length;
    assert.deepEqual(await commands.submit(request), { ...reply, state: "already-applied" });
    await vi.waitFor(() => assert.equal(h.children.length, 2));
    h.children[1]?.ready();
    await waitForStartupSettled(h, before);
    assert.deepEqual(h.spawnRequests.map(({ args }) => args[args.indexOf("--worker-id") + 1]), [WORKER_1, WORKER_1]);
    assert.deepEqual(workerSlots.active(WORKFLOW).map(slot => slot.workerId), [WORKER_1]);
    assert.deepEqual(runs.listByWorkflow(WORKFLOW), [original]);
    assert.deepEqual(commandAudits.findByCommand(request.commandId)?.result, reply);
  });

  it.each(["crash", "idle"] as const)("settles a failed single launch after both workers stopped through %s", async mode => {
    const h = await openControlHarness({ ready: false });
    const planned = planWorkers(h, 2);
    await vi.waitFor(() => assert.equal(h.children.length, 2));
    for (const child of h.children) child.ready();
    const roster = await planned;
    assert.equal(roster.length, 2);
    if (mode === "crash") {
      for (const child of h.children) child.exit(null, "SIGKILL");
    } else {
      h.clock.advanceMonotonic(WORKER_IDLE_TIMEOUT_MS);
      const deadline = h.scheduler.pending().find(entry => entry.deadlineMonotonicMs === h.clock.monotonicMs());
      assert.ok(deadline);
      deadline.fire();
    }
    for (const member of roster) {
      await waitForWorkerExit(h, member.workerId);
      const exit = view(h, member.workerId).exit;
      if (mode === "idle") assert.ok(exit?.outcome === "stopped" && exit.reason === "idle");
      else assert.equal(exit?.outcome, "crashed");
    }
    const commands = launchCommands(h);
    const { request } = dashboardLaunch(h);
    assert.equal((await replyWhileStartupHeld(h, commands, request)).state, "applied");
    await vi.waitFor(() => assert.equal(h.children.length, 3));
    h.clock.advanceMonotonic(60_000);
    for (const entry of h.scheduler.pending()) entry.fire();
    await waitForStartupSettled(h);
    assert.deepEqual(h.children[2]?.kills, ["SIGKILL"]);
    assert.equal(h.children.length, 3);
    const { runs, workerSlots } = h.database.authority;
    assert.deepEqual(workerSlots.active(WORKFLOW).map(slot => slot.workerId), roster.map(member => member.workerId));
    const [run] = runs.listByWorkflow(WORKFLOW);
    assert.ok(run?.lifecycle.state === "terminal");
    assert.deepEqual(run.lifecycle.launchFailure, { commandId: request.commandId, queuedVersion: 1, reason: "ready-timeout" });
    assert.equal(run.claimGeneration, 0);
    assertLaunchRetry(h, run, request, commands.startupPending);
  });

  it("records a later failed launch after a different member was removed and settled", async () => {
    const h = await openControlHarness({ ready: false, reply: () => ({ state: "done", result: { closed: true } }) });
    const planned = planWorkers(h, 2);
    await vi.waitFor(() => assert.equal(h.children.length, 2));
    for (const child of h.children) child.ready();
    const [retired, survivor] = await planned;
    const commands = launchCommands(h);
    const removal = { ...envelope(h), type: "remove-worker", target: memberTarget(h, retired.workerId) };
    assert.equal((await commands.submit(removal)).state, "applied");
    assert.equal(view(h, retired.workerId).exit?.settlement, "settled");
    assert.deepEqual(h.database.authority.workerSlots.active(WORKFLOW).map(slot => slot.workerId), [survivor.workerId]);
    h.children.find(child => child.workerId === survivor.workerId)?.exit(null, "SIGKILL");
    await waitForWorkerExit(h, survivor.workerId);
    const { request } = dashboardLaunch(h);
    assert.equal((await replyWhileStartupHeld(h, commands, request)).state, "applied");
    await vi.waitFor(() => assert.equal(h.children.length, 3));
    assert.equal(h.children[2]?.workerId, survivor.workerId);
    h.clock.advanceMonotonic(60_000);
    for (const entry of h.scheduler.pending()) entry.fire();
    await waitForStartupSettled(h);
    const [source] = h.database.authority.runs.listByWorkflow(WORKFLOW);
    assert.ok(source?.lifecycle.state === "terminal");
    assert.equal(source.lifecycle.launchFailure?.commandId, request.commandId);
  });

  it.each(["Start", "transition"] as const)("refuses an unproved Queue and Logs explanation with no %s audit", async missing => {
    const h = await openControlHarness({ ready: false });
    const commands = launchCommands(h);
    const { request } = dashboardLaunch(h);
    assert.equal((await replyWhileStartupHeld(h, commands, request)).state, "applied");
    await vi.waitFor(() => assert.equal(h.children.length, 1));
    h.clock.advanceMonotonic(60_000);
    for (const entry of h.scheduler.pending()) entry.fire();
    await waitForStartupSettled(h);
    const [run] = h.database.authority.runs.listByWorkflow(WORKFLOW);
    assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.launchFailure);
    const descriptors = { resolve: (id: string) => DESCRIPTORS.find(descriptor => descriptor.id === id) };
    const detail = () => readStoredRunWorkflow({ descriptors, canonical: { reader: h.lifecycle, database: h.database, descriptors } }, run);
    assert.equal(detail().state, "registered");
    const commandId = missing === "Start" ? request.commandId
      : lifecycleCommandId("failed-launch", { commandId: request.commandId, runId: run.envelope.runId });
    editOpenStore(DatabaseSync, { database: h.database, profile: { path: syntheticDatabasePath(h.database) } }, raw =>
      editStoredProof(raw, "command_audits_retained", "DELETE FROM command_audits WHERE command_id=?", [commandId]));
    assert.throws(detail, /launch-failure-evidence-unavailable/u);
    assert.throws(() => servedDay(h, commands.startupPending), /launch-failure-evidence-unavailable/u);
  });

  it("refuses launch Retry after a fresh Start in another session commits a write for the same item", async () => {
    const h = await openControlHarness({ ready: false });
    h.clock.setWall(new Date(WRITE_TIME));
    const commands = launchCommands(h);
    const workflow = "work-study";
    const start = () => dashboardLaunch(h, "10873690", { workflowId: workflow, dryRun: false }).request;
    assert.equal((await commands.submit(start())).state, "applied");
    await vi.waitFor(() => assert.equal(h.children.length, 1));
    h.clock.advanceMonotonic(60_000);
    for (const entry of h.scheduler.pending()) entry.fire();
    await vi.waitFor(() => assert.deepEqual(h.children[0]?.kills, ["SIGKILL"]));
    await vi.waitFor(() => assert.equal(commands.startupPending(workflow), false));
    const { runs, writeIntents } = h.database.authority;
    const [source] = runs.listByWorkflow(workflow);
    assert.ok(source?.lifecycle.state === "terminal" && source.lifecycle.launchFailure);
    const runId = source.envelope.runId;
    const prior = () => servedDay(h, commands.startupPending).queueSurfaces.find(row => row.runId === runId);
    assert.equal(prior()?.actions.some(action => action.key === "retry-launch"), true);
    assert.equal((await commands.submit(start())).state, "applied");
    await vi.waitFor(() => assert.equal(h.children.length, 2));
    const worker = h.children[1];
    assert.ok(worker);
    worker.ready();
    await vi.waitFor(() => assert.equal(commands.startupPending(workflow), false));
    const claim = runs.claimNext({ workflow, workerId: worker.workerId, now: WRITE_TIME });
    assert.ok(claim.state === "claimed");
    const later = claim.run;
    assert.notEqual(later.sessionId, source.sessionId);
    assert.equal(later.envelope.itemId, source.envelope.itemId);
    assert.equal(later.envelope.attempt, source.envelope.attempt + 1);
    assert.equal(later.envelope.retryOf, undefined);
    await commitOwnedWrite(h.database, later);
    h.clock.setWall(new Date(COMMIT_TIME));
    worker.exit(1, null);
    await waitForWorkerExit(h, worker.workerId);
    assert.equal(runs.get(later.envelope.runId)?.lifecycle.state, "terminal");
    assert.deepEqual(writeIntents.listByRun(later.envelope.runId).map(intent => intent.status), ["committed"]);
    assert.equal(prior()?.failedLaunch, true);
    assert.equal(prior()?.actions.some(action => action.kind === "command" && action.command === "retry"), false);
    const retry = { commandId: nextCommandId(), requestedAt: COMMIT_TIME, requestedBy: "local-operator",
      source: "run-detail", family: "run", type: "retry", target: { runId, expectedVersion: source.version } };
    assert.equal(h.kernel.execute(retry).state, "rejected");
    assert.equal(runs.listByWorkflow(workflow).length, 2);
    assert.deepEqual(runs.get(runId), source);
  });

  it.each(["changed", "claimed", "replacement"] as const)("retains the current owner when a failed launch is %s", async mode => {
    await assertRetainedOwner(mode, mode === "replacement" ? "exit" : "setup");
  });

  it.each(["changed", "claimed"] as const)("preserves the %s run after worker readiness times out", async mode => {
    await assertRetainedOwner(mode, "timeout");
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
    const unrelated = dashboardLaunch(h, "10873691");
    assert.equal((await h.kernel.executeStart(unrelated.request)).state, "applied");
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
    const rows = h.database.authority.runs.listByWorkflow(WORKFLOW);
    assert.ok(reply?.state === "applied");
    const original = reply.affectedTargets.find(target => target.family === "run");
    assert.ok(original?.family === "run");
    assert.equal(rows.find(run => run.envelope.runId === original.runId)?.lifecycle.state, "terminal");
    assert.equal(rows.find(run => run.envelope.runId !== original.runId)?.lifecycle.state, "queued");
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
