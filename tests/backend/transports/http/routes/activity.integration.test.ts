import { debugEventLevel } from "../../../../../src/models/events/timeline.js";

import assert from "node:assert/strict";
import { afterEach, describe, it, vi } from "vitest";
import {
  ActivityPopulationSelectionSchema, ActivityPopulationSelectedReadSchema, ActivityReportSelectionSchema,
  ACTIVITY_MEDIAN_ABSENT_REASON,
} from "../../../../../src/models/dashboard/activity.js";
import { ERROR_CATALOG } from "../../../../../src/models/failures/error-catalog.js";
import { AuthoritySnapshotChangedError } from "../../../../../src/backend/storage/sqlite/authority-errors.js";
import { DAY } from "../../../../support/helpers/backend/dashboard-harness.js";

async function startFixtureRun(h: Awaited<ReturnType<typeof harness>>) {
  const planResponse = await json(await h.app.request("/api/v1/start-plans", {
    method: "POST",
    headers: OPERATOR_JSON_HEADERS,
    body: JSON.stringify({ workflowId: "fixture-graph", submissions: [{ eid: "10873698", mode: "read-only" }], dryRun: false }),
  }));
  const started = await h.app.request("/api/v1/commands", {
    method: "POST",
    headers: OPERATOR_JSON_HEADERS,
    body: JSON.stringify({
      commandId: "9e8d7c6b-5a49-4382-9170-2f3e4d5c6b7e",
      requestedAt: h.clock.now().toISOString(),
      requestedBy: "local-operator",
      source: "start-run",
      family: "start",
      type: "start-run",
      target: {
        workflowId: "fixture-graph",
        startPlanId: planResponse.startPlanId,
        expectedVersion: planResponse.expectedVersion,
      },
      payload: planResponse.fingerprints,
    }),
  });

  assert.equal(started.status, 200, await started.text());
}

describe("BFF spine flow (start plan -> kernel -> spans -> projection)", () => {

  it("serves the Activity report and population on the navigation lane with the main read connection disabled", async () => {
    const h = await harness({ activityOnLane: true });
    await startFixtureRun(h);
    const snapshot = vi.spyOn(h.database, "withAuthorityReadSnapshot").mockImplementation(() => { throw new Error("main-connection read"); });
    try {
      const reportResponse = await h.app.request(`/api/v1/reports/activity?from=${DAY}&to=${DAY}`);
      assert.equal(reportResponse.status, 200, await reportResponse.clone().text());
      const report = ActivityReportSelectionSchema.parse(await reportResponse.json());
      assert.equal(report.totalRuns, 1);
      const population = await h.app.request(`/api/v1/reports/activity/population?from=${DAY}&to=${DAY}`);
      assert.equal(population.status, 200, await population.clone().text());
      ActivityPopulationSelectionSchema.parse(await population.json());
      assert.equal(snapshot.mock.calls.length, 0);
    } finally { snapshot.mockRestore(); }
  });

  it("serves the Activity report over a NAMED range and refuses one the caller never named", async () => {
    const h = await harness();
    await startFixtureRun(h);
    const report = ActivityReportSelectionSchema.parse(
      await (await h.app.request(`/api/v1/reports/activity?from=${DAY}&to=${DAY}`)).json(),
    );
    const day = await json(await h.app.request(`/api/v1/dashboard?day=${DAY}`));
    assert.equal(report.totalRuns, (day.queueSurfaces as unknown[]).length);
    const absentMedian = { measuredRuns: 0, medianMs: { state: "absent" as const, reason: ACTIVITY_MEDIAN_ABSENT_REASON } };
    const noOutcomes = { done: 0, failed: 0, attention: 0 };
    const openDay = { day: DAY, runs: 1, outcomes: noOutcomes, typicalTime: absentMedian };
    assert.deepEqual(report.outcomeSplit, noOutcomes);
    assert.deepEqual(report.typicalMedian, absentMedian);
    assert.deepEqual(report.days, [openDay]);
    assert.deepEqual(report.workflows, [{
      workflowId: "fixture-graph",
      registration: { state: "registered", label: "Fixture Graph", code: "fx", categoryId: "operations" },
      runs: 1,
      completion: { readBack: 0, warnings: 0, warningsUnknown: 0 },
      needsAttention: 0, typicalTime: { measure: "successful-root-run-mean", measuredRuns: 0, unmeasuredRuns: 0, meanMs: { state: "absent", reason: "no successful root run in range carries a duration" } },
      typicalMedian: absentMedian,
      outcomes: noOutcomes,
      days: [openDay],
      failedAt: [],
      failed: 0, cancelled: 0, partial: 0, open: 1,
    }]);
    assert.equal(report.terminalRuns, 0);
    assert.equal(report.durations.medianMs.state, "absent");

    for (const path of ["/api/v1/reports/activity", `/api/v1/reports/activity?from=${DAY}`]) {
      const missing = await h.app.request(path);
      assert.equal(missing.status, 400);
      const failure = await json(missing);
      assert.equal(failure.code, "SCHEMA_INVALID");
      assert.match(String(failure.message), /requires both from= and to=/u);
    }

    const badBound = await h.app.request(`/api/v1/reports/activity?from=today&to=${DAY}`);
    assert.equal(badBound.status, 400);
    assert.equal((await json(badBound)).code, "SCHEMA_INVALID");

    const inverted = await h.app.request(`/api/v1/reports/activity?from=${DAY}&to=2026-08-01`);
    assert.equal(inverted.ok, false);
    assert.match(String((await json(inverted)).message), /ends before it starts/);
  });
});

import { OPERATOR_JSON_HEADERS, disposeHttpRouteHarness, faultAuthoritySnapshot, harness, json } from "../../../../support/helpers/backend/http-route-harness.js";
afterEach(disposeHttpRouteHarness);

it("returns 404 for the three retired dashboard reads", async () => {
  const { app } = await harness();
  for (const path of ["/api/v1/settings/facts", "/api/v1/storage/run-history", "/api/v1/reports/activity.csv"]) {
    const response = await app.request(path);
    assert.equal(response.status, 404, path);
    assert.equal((await json(response)).code, "ROUTE_NOT_FOUND");
  }
});

it("serves selected population reads and maps malformed, foreign and stale selections to catalog refusals", async () => {
  const h = await harness();
  const path = "/api/v1/reports/activity/population";
  const range = { from: DAY, to: DAY };
  const selected = ActivityPopulationSelectionSchema.parse(await (await h.app.request(`${path}?${new URLSearchParams(range)}`)).json());
  const query = { ...range, snapshot: selected.snapshot.token };
  const read = await h.app.request(`${path}/selected?${new URLSearchParams(query)}`);
  assert.equal(read.status, 200);
  assert.deepEqual(ActivityPopulationSelectedReadSchema.parse(await read.json()), { selection: selected, browse: null });
  const foreign = await harness();
  const cases = [
    [h.app, `${path}?from=${DAY}`, "ACTIVITY_POPULATION_RANGE_INVALID", 400],
    [h.app, `${path}?from=${DAY}&from=${DAY}&to=${DAY}`, "ACTIVITY_POPULATION_RANGE_INVALID", 400],
    [h.app, `${path}?${new URLSearchParams({ ...range, extra: "x" })}`, "ACTIVITY_POPULATION_RANGE_INVALID", 400],
    [h.app, `${path}/selected?${new URLSearchParams({ ...query, browse: "{" })}`, "ACTIVITY_POPULATION_BROWSE_INVALID", 400],
    [h.app, `${path}/selected?${new URLSearchParams({ ...query, browse: JSON.stringify({ metric: "completed", page: -1 }) })}`, "ACTIVITY_POPULATION_BROWSE_INVALID", 400],
    [h.app, `${path}/selected?${new URLSearchParams({ ...query, snapshot: selected.report.snapshot.token })}`, "ACTIVITY_SNAPSHOT_INVALID_OR_EXPIRED", 409],
    [foreign.app, `${path}/selected?${new URLSearchParams(query)}`, "ACTIVITY_SNAPSHOT_INVALID_OR_EXPIRED", 409],
    [h.app, `${path}.csv`, "ACTIVITY_POPULATION_RANGE_INVALID", 400],
    [h.app, `${path}.csv?from=${DAY}`, "ACTIVITY_POPULATION_RANGE_INVALID", 400],
    [h.app, `${path}.csv?${new URLSearchParams({ ...query, to: "2026-09-10" })}`, "ACTIVITY_SNAPSHOT_STALE_OR_SELECTION_MISMATCH", 409],
  ] as const;
  for (const [app, url, code, status] of cases) {
    const response = await app.request(url);
    assert.equal(response.status, status, url);
    const failure = await json(response);
    assert.equal(failure.code, code);
    assert.equal(failure.message, ERROR_CATALOG[code].text);
  }
});

it("logs population failure metadata without retaining the caught value and serves catalog text", async () => {
  const h = await harness();
  const logs = { debug: () => faultAuthoritySnapshot(h).debug };
  const detail = "activity-query-unavailable-detail";
  const spy = vi.spyOn(h.database, "withAuthorityReadSnapshot")
    .mockImplementation(() => { throw Object.assign(new Error(detail), { code: "STORAGE_PROFILE_NEWER_VERSION" }); });
  let response: Response;
  try { response = await h.app.request(`/api/v1/reports/activity/population?from=${DAY}&to=${DAY}`); }
  finally { spy.mockRestore(); }
  assert.equal(response.status, 500);
  const body = await json(response);
  assert.equal(body.code, "DASHBOARD_READ_FAILED");
  assert.equal(body.message, ERROR_CATALOG.DASHBOARD_READ_FAILED.text);
  assert.equal(JSON.stringify(body).includes(detail), false);
  const events = logs.debug();
  const diagnostic = events.find(row => row.payload.kind === "debug" && row.payload.event.code === "DASHBOARD_READ_FAILED");
  assert.ok(diagnostic);
  assert.equal(diagnostic.payload.kind, "debug");
  if (diagnostic.payload.kind !== "debug") throw new Error("debug event expected");
  assert.equal(debugEventLevel(diagnostic.payload.event), "error");
  assert.equal(diagnostic.payload.event.reason, "operation-failed");
  assert.equal(diagnostic.payload.event.route, "/api/v1/reports/activity/population");
  const correlationId = diagnostic.payload.event.correlationId;
  const causeIndex = events.findIndex(row => row.payload.kind === "debug" && row.payload.event.reason === "request-cause"
    && row.payload.event.code === "STORAGE_PROFILE_NEWER_VERSION" && row.payload.event.correlationId === correlationId);
  assert.ok(causeIndex > events.indexOf(diagnostic), "the correlated cause must follow the visible request outcome");
  assert.equal(JSON.stringify(diagnostic).includes(detail), false);
});

it("keeps population snapshot changes retryable", async () => {
  const h = await harness();
  const base = "/api/v1/reports/activity/population";
  const range = `from=${DAY}&to=${DAY}`;
  const initial = await h.app.request(`${base}?${range}`);
  const { snapshot } = ActivityPopulationSelectionSchema.parse(await initial.json());
  const spy = vi.spyOn(h.database, "withAuthorityReadSnapshot").mockImplementation(() => { throw new AuthoritySnapshotChangedError(); });
  try {
    for (const path of [`${base}?${range}`, `${base}/selected?${range}&snapshot=${snapshot.token}`,
      `${base}.csv?${range}&snapshot=${snapshot.token}`]) {
      const response = await h.app.request(path);
      assert.equal(response.status, 503);
      assert.equal((await json(response)).code, "STORAGE_SNAPSHOT_CHANGED");
    }
  } finally { spy.mockRestore(); }
});
