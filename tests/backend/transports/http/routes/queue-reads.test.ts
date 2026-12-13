import assert from "node:assert/strict";
import { Hono } from "hono";
import { it, vi } from "vitest";
import type { DashboardApp } from "../../../../../src/backend/transports/http/routes/api-types.js";
import { failureStatus } from "../../../../../src/backend/transports/http/routes/failure-status.js";
import { registerQueueReadRoutes } from "../../../../../src/backend/transports/http/routes/queue-reads.js";

it.each(["day=2026-12-02", "extra=true"])("rejects an extra day query field %s before reading the Queue", async extra => {
  const app: DashboardApp = new Hono();
  app.onError((error, c) => {
    const { body, status } = failureStatus(error);
    return c.json(body, status);
  });
  const day = vi.fn(() => "{}");
  registerQueueReadRoutes(app, { queue: { day } });
  const response = await app.request(`/api/v1/dashboard?day=2026-12-01&${extra}`);
  assert.equal(response.status, 400);
  assert.equal(day.mock.calls.length, 0);
});
