import assert from "node:assert/strict";
import { it } from "vitest";
import { requireStoppedPool } from "../../../../src/backend/runtime/workers/worker-pool.js";
import { flush, member, running, world } from "../../../support/helpers/backend/worker-pool-world.js";

it("settles the current claim after a closed work notification channel and observed child exit", async () => {
  const w = world(), { port } = await running(w);
  port.state.sendError = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
  w.pool.wakeForWork(member.workflowId);
  await flush();
  assert.equal(w.pool.snapshot()[0]?.state, "stopping");
  assert.equal(w.settled.length, 0);

  port.exit(1);
  const views = await w.pool.stopAll("shutdown");
  requireStoppedPool(views);
  assert.equal(views[0]?.exit?.outcome, "crashed");
  assert.equal(w.settled.length, 1);
});
