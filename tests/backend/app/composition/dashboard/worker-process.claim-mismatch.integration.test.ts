import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { createDashboardPoolTestWorld } from "../../../../support/helpers/backend/dashboard-pool-world.js";

const w = createDashboardPoolTestWorld();
afterEach(w.cleanup);

it("keeps a worker stopped after it reports its claimed run missing, even with queued demand", async () => {
  const h = await w.openControlHarness({}, undefined, { maxWorkers: 1 });
  assert.equal((await w.launchCommands(h).submit(w.dashboardLaunch(h).request)).state, "applied");
  await w.settleMicrotasks();
  const child = h.children[0]; assert.ok(child);
  child.emit({ kind: "worker-failed", code: "RUN_READ_UNAVAILABLE" });
  child.exit(1, null);
  await w.settleMicrotasks();
  assert.equal(h.children.length, 1);
  assert.equal(w.view(h).exit?.outcome, "crashed");
  await assert.rejects(h.workers.ensureRunning(w.WORKFLOW), { code: "RUN_READ_UNAVAILABLE" });
  assert.equal(h.children.length, 1);
});
