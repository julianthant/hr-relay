import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, it, vi } from "vitest";
import { createOperatorProjection } from "../../../../../src/backend/app/composition/dashboard/queue.js";
import { DESCRIPTORS } from "../../../../../src/backend/app/registries/workflow-registry.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { DashboardClientProvider } from "../../../../../src/dashboard/state/client-context.js";
import { LogSample } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-sample.js";
import { QUEUE_NOT_STARTING_NO_WORKER } from "../../../../../src/models/dashboard/projection.js";
import { FingerprintSchema } from "../../../../../src/rules/identity/ids.js";
import { createDashboardPoolTestWorld, type ControlHarness } from "../../../../support/helpers/backend/dashboard-pool-world.js";

vi.mock("../../../../../src/dashboard/state/run-wiring-adapter.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../../src/dashboard/state/run-wiring-adapter.js")>(),
  useRunWiring: () => ({ state: "loading" }),
}));

const { WORKFLOW, WORKER_1, openControlHarness, settleMicrotasks, view, dashboardLaunch, launchCommands, planWorkers, envelope, memberTarget, cleanup } = createDashboardPoolTestWorld();
afterEach(cleanup);

function queueRow(h: ControlHarness, runId: string) {
  const projection = createOperatorProjection({
    database: h.database, reader: h.lifecycle, workerMembers: () => h.workers.pool.snapshot(),
    descriptors: { resolve: workflowId => DESCRIPTORS.find(descriptor => descriptor.id === workflowId) },
    stateRoot: h.stateRoot, clock: h.clock, appVersion: "0.1.0", descriptorSetHash: FingerprintSchema.parse("a".repeat(64)),
    ledger: { foldActivityRange: () => { throw new Error("unrequested activity"); } },
  });
  return projection.queueSurface(runId);
}

async function stopMember(h: ControlHarness, reason: "operator" | "shutdown") {
  const current = view(h);
  if (reason === "shutdown") {
    await h.workers.pool.stopAll("shutdown");
    return;
  }
  await h.workers.pool.stop({ workerId: current.member.workerId, lifetimeId: current.lifetimeId, expectedVersion: current.version }, "operator");
}

describe("a crashed pool member is respawned while queued work remains", () => {
  it.each([
    { code: "DUO_READY_CREDENTIAL_REQUIRED", summary: "Duo isn't set up. Set it up in Settings." },
    { code: "DUO_DISPOSABLE_PROFILE_CLONE", summary: "This copied profile cannot sign in to Duo." },
  ] as const)("keeps a queued run blocked with $code in Queue and Logs until an explicit start", async ({ code, summary }) => {
    const h = await openControlHarness({ ready: false });
    assert.equal((await launchCommands(h).submit(dashboardLaunch(h).request)).state, "applied");
    await settleMicrotasks();
    const child = h.children[0];
    assert.ok(child);
    child.emit({ kind: "worker-setup-refused", code });
    child.exit(1, null);
    await settleMicrotasks();

    const exit = view(h).exit;
    assert.equal(exit?.outcome, "setup-refused");
    assert.equal(exit.failureCode, code);
    assert.equal(h.children.length, 1);
    const [run] = h.database.authority.runs.listByWorkflow(WORKFLOW);
    assert.ok(run);
    assert.equal(run.lifecycle.state, "queued");
    const row = queueRow(h, run.envelope.runId);
    assert.ok(row);
    assert.deepEqual(row.notStarting, { code, summary });
    const log = renderToStaticMarkup(createElement(DashboardClientProvider, {
      client: createDashboardClient({ baseUrl: "http://127.0.0.1" }),
      children: createElement(TooltipProvider, null, createElement(LogSample, { selection: { row, workflowLabel: "Person Lookup" } })),
    }));
    assert.ok(log.includes(summary.replaceAll("'", "&#x27;")));

    const retry = h.kernel.executeWorkerPool({ ...envelope(h), type: "retry-worker", target: memberTarget(h) });
    await settleMicrotasks();
    assert.equal(h.children.length, 2);
    h.children[1]?.ready();
    assert.equal((await retry).state, "applied");
    assert.equal(view(h).state, "running");
    assert.equal(queueRow(h, run.envelope.runId)?.notStarting, undefined);
  });

  it("respawns a crashed member once, then leaves a replacement that crashes without holding a claim exited with Cancel", async () => {
    const h = await openControlHarness({}, undefined, { maxWorkers: 1 });
    assert.equal((await launchCommands(h).submit(dashboardLaunch(h, "10873690", { items: 2 }).request)).state, "applied");
    await settleMicrotasks();
    assert.equal(h.children.length, 1);
    h.children[0]?.exit(1, null);
    await settleMicrotasks();
    assert.equal(h.children.length, 2, "one crash with queued work spawns one replacement");
    assert.equal(view(h).state, "running");
    h.children[1]?.exit(1, null);
    await settleMicrotasks();
    assert.equal(h.children.length, 2, "the replacement's crash does not spawn a third process");
    assert.equal(view(h).exit?.outcome, "crashed");
    assert.equal(h.faults.length, 0);
    const runs = h.database.authority.runs.listByWorkflow(WORKFLOW);
    const queued = runs.filter(run => run.lifecycle.state === "queued");
    const failed = runs.filter(run => run.lifecycle.state === "terminal");
    assert.equal(queued.length, 2);
    assert.equal(failed.length, 0);
    const row = queueRow(h, queued[0]?.envelope.runId ?? "");
    assert.ok(row);
    assert.equal(row.status, "queued");
    assert.deepEqual(row.notStarting, QUEUE_NOT_STARTING_NO_WORKER);
    assert.equal(row.actions.some(action => action.key === "cancel"), true);
  });

  it("replaces each member that exits holding a durable claim, failing only that run, and the replacement claims the next", async () => {
    const h = await openControlHarness({}, undefined, { maxWorkers: 1 });
    assert.equal((await launchCommands(h).submit(dashboardLaunch(h, "10873690", { items: 4 }).request)).state, "applied");
    await settleMicrotasks();
    for (const index of [0, 1, 2]) {
      const child = h.children[index];
      assert.ok(child);
      const claimed = h.database.authority.runs.claimNext({ workflow: WORKFLOW, workerId: WORKER_1, now: h.clock.now().toISOString() });
      assert.ok(claimed.state === "claimed");
      // Replacements decide from the durable claim alone: one unwinds to idle as a flush timeout does, the next exits without any activity.
      if (index === 1) child.emit({ kind: "worker-activity", activity: { state: "idle" } });
      child.emit({ kind: "worker-failed", code: "WORKER_LOG_CHANNEL_FAILED" });
      child.exit(1, null);
      await settleMicrotasks();
      assert.equal(h.children.length, index + 2, `exit ${String(index + 1)} holding a claim spawns a replacement`);
      assert.equal(view(h).state, "running");
      const failed = h.database.authority.runs.get(claimed.run.envelope.runId);
      assert.ok(failed?.lifecycle.state === "terminal" && failed.lifecycle.outcome === "failed");
      assert.equal(h.database.authority.failures.get(failed.lifecycle.failureId ?? "")?.code, "RUN_INTERRUPTED_BY_CRASH");
    }
    const next = h.database.authority.runs.claimNext({ workflow: WORKFLOW, workerId: WORKER_1, now: h.clock.now().toISOString() });
    assert.equal(next.state, "claimed");
    assert.equal(h.faults.length, 0);
  });

  it("does not respawn a requested stop or a shutdown drain", async () => {
    for (const reason of ["operator", "shutdown"] as const) {
      const h = await openControlHarness();
      assert.equal((await launchCommands(h).submit(dashboardLaunch(h).request)).state, "applied");
      await settleMicrotasks();
      await stopMember(h, reason);
      await settleMicrotasks();
      assert.equal(h.children.length, 1, reason);
      assert.equal(view(h).exit?.outcome, "stopped");
      await h.workers.pool.stopAll("shutdown");
    }
  });

  it("does not respawn a crash when the workflow has no queued work, and shutdown then completes", async () => {
    const h = await openControlHarness();
    await planWorkers(h, 1);
    await settleMicrotasks();
    h.children[0]?.exit(1, null);
    await settleMicrotasks();
    assert.equal(h.children.length, 1);
    assert.equal(view(h).state, "exited");
    assert.equal(view(h).exit?.outcome, "crashed");
    const views = await h.workers.pool.stopAll("shutdown");
    assert.deepEqual(views.map(member => member.exit?.outcome), ["crashed"]);
  });

  it("finishes shutdown with WORKER_EXIT_UNOBSERVED after a pre-readiness fault whose exit never arrives", async () => {
    const h = await openControlHarness({ ready: false });
    assert.equal((await launchCommands(h).submit(dashboardLaunch(h).request)).state, "applied");
    await settleMicrotasks();
    const child = h.children[0]; assert.ok(child);
    Object.assign(child, { kill: (signal: string | undefined) => { child.kills.push(signal); return true; } });
    child.emit({ kind: "not-a-worker-message" });
    await settleMicrotasks();
    assert.equal(view(h).state, "stopping");
    const stopping = h.workers.pool.stopAll("shutdown").then(() => [], (error: unknown): unknown[] => error instanceof AggregateError ? error.errors.map((item: unknown) => item) : [error]);
    h.clock.advanceMonotonic(600_000);
    for (const entry of h.scheduler.pending()) if (!entry.cancelled() && entry.deadlineMonotonicMs <= h.clock.monotonicMs()) entry.fire();
    const failures: unknown[] = [...await stopping, ...h.detachedStartupFailures];
    assert.equal(view(h).held, "exit-unobserved");
    assert.equal(child.exited, false);
    const codes = (error: unknown): unknown[] => error instanceof Error ? ["code" in error ? error.code : undefined, ...codes(error.cause)] : [];
    assert.ok(failures.flatMap(codes).includes("WORKER_EXIT_UNOBSERVED"), String(failures));
  });
});
