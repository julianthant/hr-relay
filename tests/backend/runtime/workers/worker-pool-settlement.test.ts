import assert from "node:assert/strict";
import { it } from "vitest";
import { WorkerPoolError } from "../../../../src/backend/runtime/workers/worker-pool.js";
import { WORKER_EXIT_SETTLEMENT_TIMEOUT_MS } from "../../../../src/backend/runtime/workers/worker-pool-settlement.js";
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
