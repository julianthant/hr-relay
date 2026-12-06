import assert from "node:assert/strict";
import { it } from "vitest";
import { WorkerPoolError } from "../../../../src/backend/runtime/workers/worker-pool.js";
import { WORKER_EXIT_SETTLEMENT_TIMEOUT_MS } from "../../../../src/backend/runtime/workers/worker-pool-settlement.js";
import { flush, running, world } from "../../../support/helpers/backend/worker-pool-world.js";

it("fails shutdown with a named custody failure when an exited worker's settlement never finishes", async () => {
  const w = world({ settle: () => new Promise<void>(() => undefined) });
  const { port } = await running(w);
  port.exit(1, null); await flush();
  const stop: { outcome: unknown } = { outcome: "pending" };
  const all = w.pool.stopAll("shutdown").then(() => { stop.outcome = "stopped"; }, (error: unknown) => { stop.outcome = error; });
  await flush();
  await w.advance(WORKER_EXIT_SETTLEMENT_TIMEOUT_MS - 1);
  assert.equal(stop.outcome, "pending");
  await w.advance(1);
  await all;
  assert.ok(stop.outcome instanceof WorkerPoolError);
  assert.equal(stop.outcome.code, "WORKER_EXIT_SETTLEMENT_FAILED");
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
