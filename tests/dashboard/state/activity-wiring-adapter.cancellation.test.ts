// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { useActivityWiring, type ActivityClient } from "../../../src/dashboard/state/activity-wiring-adapter.js";
import { QueueSurfaceWireSchema } from "../../../src/models/dashboard/projection.js";
import { RunDetailSectionResponseSchema, RunDetailWireSchema } from "../../../src/models/dashboard/run-detail.js";
import { FIXTURE_DAY_WIRE, FIXTURE_IDS, FIXTURE_RUN_DETAILS } from "../../support/fixtures/dashboard/fixture-day.js";
import { browseResult, changeRunData, clientOf, selection, sources } from "../../support/helpers/dashboard/activity-wiring-fixtures.js";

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

it.each(["browse", "day", "logs"])("stops a closed Analytics selection at the held %s read", async stage => {
  const selected = selection([{ status: "done" }]), client = clientOf(selected);
  const run = selected.population[0];
  const browse = { metric: "completed" as const, page: 0, run: run.runId };
  const policy = { fixture: "served" as const };
  const held = Promise.withResolvers<void>();
  const fixture = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.runId === FIXTURE_IDS.doneRun);
  assert.ok(fixture);
  const row = QueueSurfaceWireSchema.parse({ ...fixture, runId: run.runId, workflowId: run.workflowId, attempt: run.attempt });
  const detail = FIXTURE_RUN_DETAILS[FIXTURE_IDS.doneRun];
  client.readActivityPopulation = vi.fn<ActivityClient["readActivityPopulation"]>(async () => {
    if (stage === "browse") await held.promise;
    return { selection: selected, browse: browseResult(selected, browse) };
  });
  client.dashboardDay = vi.fn<ActivityClient["dashboardDay"]>(async () => {
    if (stage === "day") await held.promise;
    return { ...FIXTURE_DAY_WIRE, queueSurfaces: [row] };
  });
  client.runDetail = vi.fn<ActivityClient["runDetail"]>(async () => RunDetailWireSchema.parse({
    ...detail, runId: row.runId, rowRevision: row.rowRevision, availableSections: ["logs"], captures: undefined, timeline: { events: [], steps: [] },
    header: { ...detail.header, runId: row.runId, workflowId: row.workflowId, traceId: row.traceId, attempt: row.attempt },
  }));
  client.runSection = vi.fn<ActivityClient["runSection"]>(async () => {
    await held.promise;
    return RunDetailSectionResponseSchema.parse({ section: "logs", payload: { runId: row.runId, rows: [], notes: [], nextCursor: { state: "present", value: `lc:${"a".repeat(64)}:5` } } });
  });
  const root = createRoot(document.createElement("div"));
  let state: ReturnType<typeof useActivityWiring>;
  function Probe() {
    state = useActivityWiring(client, selected.report, browse, { sources: policy, enabled: true });
    return null;
  }
  try {
    await act(async () => root.render(createElement(Probe)));
    const signal = vi.mocked(client.readActivityPopulation).mock.calls[0]?.[2];
    assert.equal(signal?.aborted, false);
    if (stage !== "browse") assert.equal(vi.mocked(client.dashboardDay).mock.calls[0]?.[1], signal);
    if (stage === "logs") {
      assert.equal(vi.mocked(client.runDetail).mock.calls[0]?.[1], signal);
      assert.equal(vi.mocked(client.runSection).mock.calls[0]?.[2]?.signal, signal);
    }
    await act(async () => root.render(null));
    assert.equal(signal?.aborted, true);
    await act(async () => held.resolve());
    assert.equal(vi.mocked(client.dashboardDay).mock.calls.length, stage === "browse" ? 0 : 1);
    assert.equal(vi.mocked(client.runDetail).mock.calls.length, stage === "logs" ? 1 : 0);
    assert.equal(vi.mocked(client.runSection).mock.calls.length, stage === "logs" ? 1 : 0);
    await assert.rejects(state!.exportCsv());
    assert.equal(vi.mocked(client.exportActivityPopulationCsv).mock.calls.length, 0);
  } finally {
    held.resolve();
    await act(async () => root.unmount());
  }
});
