import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { createDashboardPoolTestWorld } from "../../../../support/helpers/backend/dashboard-pool-world.js";

const w = createDashboardPoolTestWorld();
afterEach(w.cleanup);

async function heldAfterMissingClaim(maxWorkers: number) {
  const h = await w.openControlHarness({}, undefined, { maxWorkers });
  assert.equal((await w.launchCommands(h).submit(w.dashboardLaunch(h).request)).state, "applied");
  await w.settleMicrotasks();
  const child = h.children[0]; assert.ok(child);
  child.emit({ kind: "worker-failed", code: "RUN_READ_UNAVAILABLE" });
  child.exit(1, null);
  await w.settleMicrotasks();
  assert.equal(h.children.length, 1);
  assert.equal(w.view(h).exit?.outcome, "crashed");
  return h;
}

it("keeps a worker stopped after it reports its claimed run missing, even with queued demand", async () => {
  const h = await heldAfterMissingClaim(1);
  await assert.rejects(h.workers.ensureRunning(w.WORKFLOW), { code: "RUN_READ_UNAVAILABLE" });
  assert.equal(h.children.length, 1);
});

it("starts a healthy stopped peer for queued demand instead of the lower held slot", async () => {
  const h = await heldAfterMissingClaim(2);
  await w.planWorkers(h, 2);
  await h.workers.ensureRunning(w.WORKFLOW);
  await w.settleMicrotasks();
  assert.equal(h.children.length, 2);
  assert.equal(w.view(h).exit?.outcome, "crashed");
  assert.equal(h.workers.pool.snapshot().filter(view => view.state === "running").length, 1);
});
