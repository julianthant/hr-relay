import assert from "node:assert/strict";
import { Hono } from "hono";
import { it, vi } from "vitest";
import type { DashboardApp } from "../../../../../src/backend/transports/http/routes/api-types.js";
import { failureStatus } from "../../../../../src/backend/transports/http/routes/failure-status.js";
import { registerPreflightReadRoutes } from "../../../../../src/backend/transports/http/routes/preflight-reads.js";

function preflightApp() {
  const app: DashboardApp = new Hono();
  app.onError((error, c) => {
    const { body, status } = failureStatus(error);
    return c.json(body, status);
  });
  const read = vi.fn(() => ({ state: "unavailable" as const, reason: "No report" }));
  registerPreflightReadRoutes(app, { preflight: { read } });
  return { app, read };
}

const selection = encodeURIComponent(JSON.stringify({ workflowId: "person-lookup" }));

it.each(["selection=%7B", "seletion=wrong", `selection=${selection}&selection=%7B`])(
  "refuses invalid Preflight query %s before reading readiness", async query => {
    const { app, read } = preflightApp();
    const response = await app.request(`/api/v1/preflight?${query}`);
    assert.equal(response.status, 400);
    assert.equal(read.mock.calls.length, 0);
  },
);

it("keeps general readiness separate from the selected workflow", async () => {
  const { app, read } = preflightApp();
  assert.equal((await app.request("/api/v1/preflight")).status, 200);
  assert.equal((await app.request(`/api/v1/preflight?selection=${selection}`)).status, 200);
  assert.deepEqual(read.mock.calls, [[undefined], [{ workflowId: "person-lookup" }]]);
});
