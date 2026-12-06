import { registerQueueReadRoutes } from "./queue-reads.js";
import type { DashboardApp } from "./api-types.js";
import type { QueueRouteDeps } from "./queue-types.js";

export function registerQueueRoutes(app: DashboardApp, deps: QueueRouteDeps): void {
  app.post("/api/v1/rerun-warnings", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(deps.startPlans.previewWarnings(await c.req.json()));
  });
  registerQueueReadRoutes(app, deps);

  app.post("/api/v1/start-plans", async (c) => {
    const body: unknown = await c.req.json();
    const { startPlans } = deps;
    if (startPlans.prepareAndPlan !== undefined) return c.json(await startPlans.prepareAndPlan(body, c.req.raw.signal));
    await startPlans.prepare?.(body, c.req.raw.signal);
    return c.json(startPlans.plan(body));
  });

}
