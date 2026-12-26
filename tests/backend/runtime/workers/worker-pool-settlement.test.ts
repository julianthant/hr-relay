import assert from "node:assert/strict";
import { it } from "vitest";
import { WorkerPoolError } from "../../../../src/backend/runtime/workers/worker-pool.js";
import {
  reconcileWorkerLog, reconcileExitEffects, settleWorkerExit, WORKER_EXIT_SETTLEMENT_TIMEOUT_MS, WorkerExitLogUnreconciledError,
} from "../../../../src/backend/runtime/workers/worker-pool-settlement.js";
import { fakeHost, open, settleAll, workerPipe } from "../../../support/helpers/backend/workflow-browser-host.js";
import { flush, member, running, world } from "../../../support/helpers/backend/worker-pool-world.js";

it("fails shutdown with a named custody failure when an exited worker's settlement never finishes", async () => {
  const w = world({ settle: () => new Promise<void>(() => undefined) });
  const { port } = await running(w);
  port.exit(1, null); await flush();
  let settled = false;
  const all = w.pool.stopAll("shutdown").then(() => undefined, (error: unknown) => error).finally(() => { settled = true; });
  await flush();
  await w.advance(WORKER_EXIT_SETTLEMENT_TIMEOUT_MS - 1);
  assert.equal(settled, false);
  await w.advance(1);
  const failure = await all;
  assert.ok(failure instanceof WorkerPoolError);
  assert.equal(failure.code, "WORKER_EXIT_SETTLEMENT_FAILED");
});

it("completes shutdown once an exited worker's pending settlement finishes within the bound", async () => {
  const settlement = Promise.withResolvers<void>();
  const w = world({ settle: () => settlement.promise });
  const { port } = await running(w);
  port.exit(1, null); await flush();
  let done = false;
  const all = w.pool.stopAll("shutdown").then(views => { done = true; return views; });
  await w.advance(WORKER_EXIT_SETTLEMENT_TIMEOUT_MS - 1);
  assert.equal(done, false);
  settlement.resolve();
  const views = await all;
  assert.deepEqual(views.map(view => [view.state, view.exit?.outcome, view.exit?.settlement]), [["exited", "crashed", "settled"]]);
});

it("ends a Retry and a Stop waiting on a pending settlement with the named failure, so shutdown is not held behind them", async () => {
  const w = world({ settle: () => new Promise<void>(() => undefined) });
  const { port } = await running(w);
  port.exit(1, null); await flush();
  const exited = w.pool.snapshot()[0]; assert.ok(exited);
  const caught = (pending: Promise<unknown>) => pending.then(() => undefined, (error: unknown) => error);
  const retry = caught(w.pool.start(member));
  const stop = caught(w.pool.stop({ workerId: member.workerId, lifetimeId: exited.lifetimeId, expectedVersion: exited.version }, "operator"));
  const shutdown = caught(w.pool.stopAll("shutdown"));
  await flush();
  await w.advance(WORKER_EXIT_SETTLEMENT_TIMEOUT_MS);
  for (const failure of await Promise.all([retry, stop, shutdown])) {
    assert.ok(failure instanceof WorkerPoolError);
    assert.equal(failure.code, "WORKER_EXIT_SETTLEMENT_FAILED");
  }
  assert.equal(w.ports.length, 1, "the unsettled member stays reserved");
});

it("bounds a Restart repeating a failed settlement and keeps the worker reserved while recovery is still running", async () => {
  const barrier = Promise.withResolvers<void>();
  let calls = 0;
  const w = world({ settle: () => {
    if (++calls === 1) throw new Error("first settlement failed");
    return barrier.promise;
  } });
  const { port } = await running(w);
  port.exit(1, null); await flush();
  let result: unknown;
  void w.pool.start(member).then(view => { result = view; }, (error: unknown) => { result = error; });
  try {
    await w.advance(WORKER_EXIT_SETTLEMENT_TIMEOUT_MS);
    assert.ok(result instanceof WorkerPoolError);
    assert.equal(result.code, "WORKER_EXIT_SETTLEMENT_FAILED");
    await assert.rejects(w.pool.start(member), { code: "WORKER_ALREADY_RUNNING" });
    assert.equal(w.ports.length, 1);
  } finally {
    barrier.resolve();
    await flush();
    w.ports[1]?.ready();
  }
});

const crashed = { code: 1, signal: null, at: "2026-12-06T00:00:00.000Z", outcome: "crashed" } as const;

it("waits for delayed browser closure before reporting a failed log reconciliation", async () => {
  const closure = Promise.withResolvers<void>();
  let done = false;
  const reconciled = reconcileExitEffects(closure.promise, Promise.reject(new Error("log-failed")))
    .then(() => undefined, (error: unknown) => error).finally(() => { done = true; });
  await flush();
  assert.equal(done, false);
  closure.resolve();
  assert.ok(await reconciled instanceof WorkerExitLogUnreconciledError);
});

it("settles runs after a log-only failure and holds them when browser closure fails", async () => {
  let settledRuns = 0;
  const settleRuns = () => { settledRuns += 1; };
  const logOnly = await settleWorkerExit(crashed, { reconcileExit: () => reconcileExitEffects(undefined, Promise.reject(new Error("log-failed"))) }, settleRuns);
  assert.equal(logOnly.state, "failed");
  assert.equal(settledRuns, 1);
  const tabs = new Error("tab-closure-failed");
  const closure = await settleWorkerExit(crashed, { reconcileExit: () => reconcileExitEffects(Promise.reject(tabs), Promise.reject(new Error("log-failed"))) }, settleRuns);
  assert.deepEqual(closure, { fact: crashed, state: "failed", cause: tabs });
  assert.equal(settledRuns, 1, "no run or lease settles without tab closure proof");
});

it("admits a Retry after a crashed worker's failed shared-tab closure is proved on the second settlement", async () => {
  const host = fakeHost(), child = workerPipe(host.server);
  child.raw();
  assert.equal((await child.request(open("onbase"))).kind, "workflow-browser-response");
  let settledRuns = 0;
  const w = world({ settle: () => { settledRuns += 1; } });
  const { port } = await running(w);
  port.port.reconcileExit = () => reconcileExitEffects(child.release(), undefined);
  host.control.closeTab = async () => { throw new Error("synthetic tab closure failure"); };
  child.kill();
  port.exit(1, null);
  await settleAll();
  assert.equal(w.pool.snapshot()[0]?.exit?.settlement, "failed");
  assert.equal(settledRuns, 0, "no run settles without tab closure proof");
  host.control.closeTab = async tab => { await tab.close(); };
  const retry = w.pool.start(member);
  await settleAll();
  w.ports[1]?.ready();
  assert.equal((await retry).state, "running");
  assert.equal(settledRuns, 1);
  assert.equal(host.attachments[0]?.tab.closed, true);
  await host.server.close();
});

it("reconciles a drained log after a forced zero exit but skips it after a clean exit", async () => {
  const reconciled: string[] = [];
  const writer = {
    async reconcile() { reconciled.push("log"); },
    reportFault() { assert.fail(); },
  };
  const exit = { code: 0, signal: null, outcome: "stopped", at: "2026-11-06T12:00:00.000Z" } as const;
  await reconcileWorkerLog(writer, true, exit);
  assert.deepEqual(reconciled, []);
  const w = world({ platform: "win32" });
  const { port, target } = await running(w);
  port.port.wasForced = () => port.kills.length > 0;
  port.port.reconcileExit = async fact => { await reconcileWorkerLog(writer, true, fact); };
  const stopped = w.pool.stop(target, "shutdown");
  await w.advance(2_000);
  port.exit(0, null);
  assert.equal((await stopped).forced, true);
  assert.deepEqual(reconciled, ["log"]);
});

it("holds the slot after two failed Windows closes inside the original observation window", async () => {
  const w = world({ platform: "win32" });
  const { port, target } = await running(w);
  port.state.killResult = false;
  const stopped = assert.rejects(w.pool.stop(target, "shutdown"), { code: "WORKER_EXIT_UNOBSERVED" });
  await w.advance(2_000);
  await w.advance(500);
  await stopped;
  assert.deepEqual(port.kills, [undefined, undefined]);
  assert.equal(w.pool.snapshot()[0]?.held, "kill-undelivered");
  await assert.rejects(w.pool.start(member), { code: "WORKER_EXIT_UNOBSERVED" });
});
