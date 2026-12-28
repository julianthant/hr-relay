// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { useActivityWiring } from "../../../src/dashboard/state/activity-wiring-adapter.js";
import { clientOf, selection, sources } from "../../support/helpers/dashboard/activity-wiring-fixtures.js";

it("keeps a pending population for its last reader and discards a departed range's late reply", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const a = selection();
  const b = selection([{ status: "failed" }], "2026-08-02");
  const c = selection([{ status: "done" }], "2026-08-03");
  const client = clientOf(a);
  const pending = Promise.withResolvers<typeof a>();
  const reads = vi.mocked(client.activityPopulation);
  reads.mockResolvedValueOnce(a).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(c);
  const root = createRoot(document.createElement("div"));
  let state: ReturnType<typeof useActivityWiring>;
  function Probe({ runs, workflows }: { runs: typeof a; workflows: typeof a }) {
    state = useActivityWiring(client, runs.report, null, {
      sources, enabled: true, periods: { workflows: workflows.report, assistant: a.report },
    });
    return null;
  }
  const show = (runs: typeof a, workflows: typeof a) => act(async () => root.render(createElement(Probe, { runs, workflows })));
  try {
    await show(a, a);
    await show(b, a);
    await show(b, b);
    await show(c, b);
    assert.equal(reads.mock.calls.length, 3);
    const signal = reads.mock.calls[1][2];
    assert.ok(signal && !signal.aborted);
    assert.equal(state!.workflows.blocked, true);
    assert.equal(state!.exportReady, true);
    await show(c, c);
    assert.equal(signal.aborted, true);
    await act(async () => pending.resolve(b));
    const { data, workflows, assistant } = state!;
    assert.ok(data.state === "loaded" && workflows.data.state === "loaded");
    assert.equal(data.report.range.from, c.report.from);
    assert.equal(workflows.data.report === data.report, true);
    assert.equal(assistant.usage?.range.from, a.report.from);
    assert.equal(vi.mocked(client.activityReport).mock.calls.length, 0);
    assert.equal(reads.mock.calls.length, 3);
    await state!.exportCsv();
    assert.equal(vi.mocked(client.exportActivityPopulationCsv).mock.calls[0][0] === c, true);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
