import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { DASHBOARD_REQUEST_REPORT_MESSAGE, type DashboardErrorReport } from "../../../../../src/models/events/debug-report.js";
import { captureLogs } from "../../../../support/helpers/storage/captured-logs.js";
import { resolutionApp, resolutionFixture } from "../../../../support/helpers/failure-resolution/fixtures.js";

it("stores the browser's stream topic kinds and HTTP status", async () => {
  const f = await resolutionFixture();
  try {
    const logs = captureLogs(f.db);
    const app = resolutionApp(f);
    const reportId = randomUUID(), route = "/events/v1/dashboard-day/run";
    const response = await app.request("http://localhost/api/v1/debug/errors", {
      method: "POST", headers: { origin: "http://localhost", host: "localhost", "content-type": "application/json" },
      body: JSON.stringify({ reportId, route, status: 500, clientId: "browser", release: "test", surface: "queue",
        code: "PROJECTION_DEGRADED", reason: "operation-failed", message: DASHBOARD_REQUEST_REPORT_MESSAGE }),
    });
    assert.equal(response.status, 201, await response.text());
    const record = logs.debug().find(row => row.payload.kind === "debug" && row.payload.event.correlationId === reportId);
    assert.ok(record?.payload.kind === "debug");
    assert.equal(record.payload.event.route, route);
    assert.equal(record.payload.event.status, 500);
  } finally { await f.dispose(); }
});

it("links a dashboard report to a known run and leaves absent run identities unlinked", async () => {
  const f = await resolutionFixture();
  try {
    const logs = captureLogs(f.db);
    const app = resolutionApp(f);
    for (const runId of [f.run.envelope.runId, undefined, randomUUID()]) {
      const reportId = randomUUID();
      const response = await app.request("http://localhost/api/v1/debug/errors", {
        method: "POST", headers: { origin: "http://localhost", host: "localhost", "content-type": "application/json" },
        body: JSON.stringify({ reportId, clientId: "browser", release: "test", route: "/", surface: "app",
          code: "DASHBOARD_UNHANDLED_ERROR", message: "Synthetic failure", ...(runId === undefined ? {} : { runId }) }),
      });
      assert.equal(response.status, 201, await response.text());
      const record = logs.debug().find(row => row.payload.kind === "debug" && row.payload.event.correlationId === reportId);
      assert.ok(record);
      if (runId === f.run.envelope.runId) {
        assert.deepEqual(record.scope, { kind: "run", runId });
        assert.equal(record.workflow, "person-lookup");
        assert.ok(logs.debug().some(row => row.scope.kind === "run" && row.scope.runId === runId && row.eventId === record.eventId));
      } else {
        assert.deepEqual(record.scope, { kind: "client", clientId: "browser" });
        assert.equal(record.workflow, undefined);
        assert.equal(logs.debug().some(row => row.scope.kind === "run" && row.scope.runId === f.run.envelope.runId && row.eventId === record.eventId), false);
      }
    }
  } finally { await f.dispose(); }
});

it.each([
  { message: "debug-report-identity-conflict: synthetic", reason: "debug-report-identity-conflict" },
  { message: "quillan-petra-123456789: synthetic", reason: "cause-unavailable" },
])("logs a failed dashboard report as $reason, passing only fixed recorder tokens", async ({ message, reason }) => {
  const f = await resolutionFixture();
  try {
    const logs = captureLogs(f.db);
    const app = resolutionApp(f, { debugReportRunReader: { read: () => { throw new Error(message); } } });
    const response = await app.request("http://localhost/api/v1/debug/errors", {
      method: "POST", headers: { origin: "http://localhost", host: "localhost", "content-type": "application/json" },
      body: JSON.stringify({ reportId: randomUUID(), clientId: "browser", release: "test", route: "/", surface: "app",
        code: "DASHBOARD_UNHANDLED_ERROR", message: "Synthetic failure", runId: f.run.envelope.runId }),
    });
    assert.equal(response.status, 500);
    const causes = logs.debug().flatMap(row => row.payload.kind === "debug" && row.payload.event.category === "http"
      && row.payload.event.message === "Error" ? [row.payload.event] : []);
    assert.deepEqual(causes.map(event => [event.reason, event.code]), [[reason, "INTERNAL_FAILURE"]]);
    assert.equal(/quillan|petra|123456789|synthetic/iu.test(JSON.stringify(causes)), false);
  } finally { await f.dispose(); }
});

it("records a debug report at 64 KiB and refuses one extra byte before JSON parsing", async () => {
  const f = await resolutionFixture();
  try {
    const logs = captureLogs(f.db);
    const app = resolutionApp(f);
    const reportId = randomUUID();
    const json = JSON.stringify({ reportId, clientId: "browser", release: "test", route: "/", surface: "app",
      code: "DASHBOARD_UNHANDLED_ERROR", message: "Synthetic failure" });
    const body = json.padEnd(64 * 1024);
    const request = new Request("http://localhost/api/v1/debug/errors", {
      method: "POST", headers: { origin: "http://localhost", host: "localhost", "content-type": "application/json" }, body,
    });
    const accepted = await app.request(request);
    assert.equal(accepted.status, 201);
    assert.deepEqual(await accepted.json(), { state: "recorded", reportId });
    assert.equal(request.body?.locked, false);

    const refused = await app.request(new Request(request.url, {
      method: "POST", headers: request.headers, body: body + "x",
    }));
    assert.equal(refused.status, 413);
    assert.deepEqual(await refused.json(), {
      state: "error", code: "DEBUG_REPORT_SIZE_LIMIT", message: "Dashboard error reports are limited to 64 KiB.", retryable: false,
    });
    assert.equal(logs.debug().filter(row =>
      row.payload.kind === "debug" && row.payload.event.correlationId === reportId).length, 1);
  } finally { await f.dispose(); }
});

it("forwards the currently open run through the typed client's report path", async () => {
  const f = await resolutionFixture();
  try {
    const logs = captureLogs(f.db);
    const app = resolutionApp(f);
    let openRunId: DashboardErrorReport["runId"] = f.run.envelope.runId;
    const client = createDashboardClient({ baseUrl: "http://localhost", runId: () => openRunId,
      fetchImpl: async (url, init) => url.endsWith("/profile/state")
        ? Response.json({ state: "active", profileId: "00000000-0000-4000-8000-000000000001", epoch: 1, duoState: "ready" })
        : app.request(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), host: "localhost", origin: "http://localhost" } }),
    });
    await client.readProfileSession();
    for (const runId of [f.run.envelope.runId, undefined]) {
      openRunId = runId;
      const reportId = randomUUID();
      await client.reportError({ reportId, clientId: "browser", release: "test", route: "/", surface: "app",
        code: "DASHBOARD_UNHANDLED_ERROR", message: "Synthetic failure" });
      const record = logs.debug().find(row => row.payload.kind === "debug" && row.payload.event.correlationId === reportId);
      assert.ok(record);
      assert.deepEqual(record.scope, runId === undefined ? { kind: "client", clientId: "browser" } : { kind: "run", runId });
    }
  } finally { await f.dispose(); }
});
