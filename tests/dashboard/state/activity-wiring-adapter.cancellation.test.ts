// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { useActivityWiring } from "../../../src/dashboard/state/activity-wiring-adapter.js";
import { changeRunData, clientOf, selection, sources } from "../../support/helpers/dashboard/activity-wiring-fixtures.js";

beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
afterEach(() => vi.unstubAllGlobals());

it("coalesces hidden run changes into one visible refresh and blocks export until it settles", async () => {
  const selected = selection(), client = clientOf(selected);
  const fresh = selection([]);
  const held = Promise.withResolvers<typeof selected>();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const root = createRoot(document.createElement("div"));
  let state: ReturnType<typeof useActivityWiring>;
  function Probe() {
    state = useActivityWiring(client, selected.report, null, { sources, enabled: true });
    return null;
  }
  try {
    await act(async () => root.render(createElement(Probe)));
    assert.equal(state!.exportReady, true);
    vi.mocked(client.activityPopulation).mockImplementationOnce(() => held.promise);
    visibility.mockReturnValue("hidden");
    for (const day of [selected.report.from, selected.report.to]) {
      await act(async () => changeRunData(client, day));
      assert.equal(vi.mocked(client.activityPopulation).mock.calls.length, 1);
      assert.equal(state!.exportReady, false);
    }
    visibility.mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    assert.equal(vi.mocked(client.activityPopulation).mock.calls.length, 2);
    await assert.rejects(state!.exportCsv());
    await act(async () => held.resolve(fresh));
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    assert.equal(vi.mocked(client.activityPopulation).mock.calls.length, 2);
    assert.equal(state!.exportReady, true);
    await state!.exportCsv();
    assert.deepEqual(vi.mocked(client.exportActivityPopulationCsv).mock.calls.map(([value]) => value), [fresh]);
  } finally {
    visibility.mockRestore();
    await act(async () => root.unmount());
  }
});
