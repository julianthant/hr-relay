// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { useActivityWiring } from "../../../src/dashboard/state/activity-wiring-adapter.js";
import { ActivityView } from "../../../src/dashboard/surfaces/activity/activity-view.js";
import { LocalDateSchema } from "../../../src/rules/identity/ids.js";
import { QueueSurfaceWireSchema, type DashboardDayWire } from "../../../src/models/dashboard/projection.js";
import { FIXTURE_DAY_WIRE, FIXTURE_IDS } from "../../support/fixtures/dashboard/fixture-day.js";
import { clientOf, selection } from "../../support/helpers/dashboard/activity-wiring-fixtures.js";

const sources = { fixture: "served" } as const;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => vi.unstubAllGlobals());

it.each(["population browse", "selected run details"] as const)("replaces a hidden %s rejection before visibility cleanup", async stage => {
  const selected = selection([{ status: "done", durationMs: 1000 }]);
  const detail = stage === "selected run details";
  const browse = { metric: "completed" as const, page: 0, ...(detail ? { run: selected.population[0].runId } : {}) };
  const client = clientOf(selected);
  const reads = vi.mocked(client.readActivityPopulation);
  const days = vi.mocked(client.dashboardDay);
  const abandoned = Promise.withResolvers<never>();
  if (detail) {
    const replacement = Promise.withResolvers<never>();
    days.mockReturnValueOnce(abandoned.promise).mockReturnValueOnce(replacement.promise);
  } else reads.mockReturnValueOnce(abandoned.promise);
  const host = document.createElement("div");
  const root = createRoot(host);
  let state: ReturnType<typeof useActivityWiring>;
  function Screen() {
    state = useActivityWiring(client, selected.report, browse, { sources, enabled: true });
    return createElement(ActivityView, {
      data: state.data, pending: state.pending, blocked: !state.exportReady, notice: state.notice,
      browsing: { selection: browse, onSelection: () => {}, browse: state.browse },
      period: { range: selected.report, today: selected.report.to, onRange: () => {} },
    });
  }
  using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  try {
    await act(async () => root.render(createElement(Screen)));
    assert.equal(reads.mock.calls.length, 1);
    assert.equal(days.mock.calls.length, detail ? 1 : 0);
    const original = detail ? days.mock.calls[0]?.[1] : reads.mock.calls[0]?.[2];
    assert.equal(state!.pending, true);
    visibility.mockReturnValue("hidden");
    await act(async () => {
      assert.equal(original?.aborted, false);
      abandoned.reject(new Error("synthetic read failed before visibility cleanup"));
    });
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    assert.equal(reads.mock.calls.length, 1);
    assert.ok(host.querySelector('[role="alert"]') === null);
    visibility.mockReturnValue("visible");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    assert.equal(reads.mock.calls.length, 2);
    assert.equal(days.mock.calls.length, detail ? 2 : 0);
    const replacement = detail ? days.mock.calls[1]?.[1] : reads.mock.calls[1]?.[2];
    assert.notEqual(replacement, original);
    assert.equal(replacement?.aborted, false);
    assert.equal(state!.pending, detail);
    assert.equal(state!.exportReady, !detail);
  } finally {
    await act(async () => root.unmount());
  }
});

it.each(["completion", "failure"])("drops a hidden population %s before visibility cleanup", async outcome => {
  const selected = selection();
  const client = clientOf(selected);
  const first = Promise.withResolvers<typeof selected>();
  const reads = vi.mocked(client.activityPopulation).mockReturnValueOnce(first.promise);
  const root = createRoot(document.createElement("div"));
  let view: ReturnType<typeof useActivityWiring>;
  function Screen() {
    view = useActivityWiring(client, selected.report, null, { sources, enabled: true });
    return null;
  }
  using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  try {
    await act(async () => root.render(createElement(Screen)));
    assert.equal(reads.mock.calls.length, 1);
    const original = reads.mock.calls[0]?.[2];
    visibility.mockReturnValue("hidden");
    await act(async () => {
      assert.equal(original?.aborted, false);
      if (outcome === "completion") first.resolve(selected);
      else first.reject(new Error("hidden report refusal"));
    });
    assert.equal(view!.data.state, "loading");
    assert.equal(view!.notice, "");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    assert.equal(reads.mock.calls.length, 1);
    visibility.mockReturnValue("visible");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    assert.equal(reads.mock.calls.length, 2);
    assert.notEqual(reads.mock.calls[1]?.[2], original);
    assert.equal(view!.data.state, "loaded");
    assert.equal(view!.exportReady, true);
  } finally {
    await act(async () => root.unmount());
  }
});

it("does not enter Logs when a selected day arrives hidden before cleanup", async () => {
  const selected = selection([{ status: "done", durationMs: 1000 }]);
  const run = selected.population[0];
  const browse = { metric: "completed" as const, page: 0, run: run.runId };
  const client = clientOf(selected);
  const fixture = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.runId === FIXTURE_IDS.doneRun);
  assert.ok(fixture);
  const row = QueueSurfaceWireSchema.parse({ ...fixture, runId: run.runId, workflowId: run.workflowId, attempt: run.attempt });
  const first = Promise.withResolvers<DashboardDayWire>();
  const second = Promise.withResolvers<DashboardDayWire>();
  const days = vi.mocked(client.dashboardDay).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const root = createRoot(document.createElement("div"));
  function Screen() {
    useActivityWiring(client, selected.report, browse, { sources, enabled: true });
    return null;
  }
  using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  try {
    await act(async () => root.render(createElement(Screen)));
    assert.equal(days.mock.calls.length, 1);
    visibility.mockReturnValue("hidden");
    await act(async () => {
      assert.equal(days.mock.calls[0]?.[1]?.aborted, false);
      first.resolve({ ...FIXTURE_DAY_WIRE, day: LocalDateSchema.parse(run.day), queueSurfaces: [row] });
    });
    assert.equal(vi.mocked(client.runSection).mock.calls.length, 0);
    assert.equal(vi.mocked(client.runDetail).mock.calls.length, 0);
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    assert.equal(days.mock.calls.length, 1);
    visibility.mockReturnValue("visible");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    assert.equal(days.mock.calls.length, 2);
    assert.equal(days.mock.calls[1]?.[1]?.aborted, false);
  } finally {
    await act(async () => root.unmount());
  }
});

it("stops a selected day HTTP retry when the window hides before React cleanup", async () => {
  const selected = selection([{ status: "done", durationMs: 1000 }]);
  const browse = { metric: "completed" as const, page: 0, run: selected.population[0].runId };
  const client = clientOf(selected);
  const days: string[] = [];
  const real = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async url => {
    const request = new URL(url);
    assert.equal(request.pathname, "/api/v1/dashboard");
    days.push(request.search);
    return Response.json({ state: "error", code: "STORAGE_SNAPSHOT_CHANGED", message: "busy", retryable: true }, { status: 503 });
  } });
  client.dashboardDay = (...args) => real.dashboardDay(...args);
  const root = createRoot(document.createElement("div"));
  function Screen() {
    useActivityWiring(client, selected.report, browse, { sources, enabled: true });
    return null;
  }
  using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async () => root.render(createElement(Screen)));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const day = `?day=${selected.population[0].day}`;
    assert.deepEqual(days, [day]);
    visibility.mockReturnValue("hidden");
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    assert.deepEqual(days, [day]);
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    visibility.mockReturnValue("visible");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    assert.deepEqual(days, [day, day]);
  } finally {
    vi.useRealTimers();
    await act(async () => root.unmount());
  }
});
