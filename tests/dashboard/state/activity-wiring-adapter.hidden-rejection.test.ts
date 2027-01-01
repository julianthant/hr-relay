// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { useActivityWiring } from "../../../src/dashboard/state/activity-wiring-adapter.js";
import { ActivityView } from "../../../src/dashboard/surfaces/activity/activity-view.js";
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
