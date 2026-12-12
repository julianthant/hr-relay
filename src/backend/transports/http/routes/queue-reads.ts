import { createHash } from "node:crypto";
import { etag } from "hono/etag";
import { z } from "zod";
import type { DashboardApp } from "./api-types.js";
import type { QueueRouteDeps } from "./queue-types.js";
import { rawRouteQuery } from "./request-parameters.js";

const DayQuerySchema = z.strictObject({ day: z.iso.date() });

export function registerQueueReadRoutes(app: DashboardApp, deps: Pick<QueueRouteDeps, "queue">): void {
  app.get("/api/v1/dashboard", etag(), async (c) => {
    const { day } = DayQuerySchema.parse(rawRouteQuery(c.req.url));
    const served = await deps.queue.day(day, { tab: c.req.header("x-relay-tab"), signal: c.req.raw.signal });
    const body = typeof served === "string" ? served : JSON.stringify(served);
    return new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "private, no-cache",
      ETag: `"${createHash("sha256").update(body).digest("base64url")}"` } });
  });
}
