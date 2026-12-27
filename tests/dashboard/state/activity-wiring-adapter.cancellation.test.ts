// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { useActivityWiring, type ActivityClient } from "../../../src/dashboard/state/activity-wiring-adapter.js";
import { keptActivityRanges } from "../../../src/dashboard/state/run-data-changes.js";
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

it.each(["changed", "expired"])("waits for one visible read before browsing or exporting a %s cached range", async reason => {
  const a = selection(), b = selection([], "2026-08-02"), fresh = selection([]);
  const client = clientOf(a);
  const population = vi.mocked(client.activityPopulation);
  const held = Promise.withResolvers<typeof a>();
  population.mockResolvedValueOnce(a).mockResolvedValueOnce(b).mockReturnValueOnce(held.promise);
  const browse = { metric: "completed" as const, page: 0 };
  const reads = vi.mocked(client.readActivityPopulation);
  reads.mockResolvedValue({ selection: fresh, browse: browseResult(fresh, browse) });
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const root = createRoot(document.createElement("div"));
  let state: ReturnType<typeof useActivityWiring>;
  function Probe({ range, runs }: { range: typeof a.report; runs: boolean }) {
    state = useActivityWiring(client, range, runs ? browse : null, { sources, enabled: true });
    return null;
  }
  const show = (range: typeof a.report, runs = false) => act(async () => root.render(createElement(Probe, { range, runs })));
  const blocked = async () => {
    assert.equal(state.reading, true);
    assert.equal(state.pending, true);
    assert.equal(state.exportReady, false);
    await assert.rejects(state.exportCsv());
    assert.equal(vi.mocked(client.exportActivityPopulationCsv).mock.calls.length, 0);
    assert.equal(reads.mock.calls.length, 0);
  };
  try {
    await show(a.report);
    const original = state!.data;
    await show(b.report);
    visibility.mockReturnValue("hidden");
    await show(a.report);
    assert.deepEqual(state!.data, original);
    assert.equal(state!.reading, false);
    assert.equal(state!.exportReady, true);
    await show(b.report);
    if (reason === "changed") await act(async () => changeRunData(client, a.report.from));
    else {
      const key = `${a.report.from}:${a.report.to}`, owner = [client, undefined, client];
      const entry = keptActivityRanges.get(client, owner, key);
      assert.ok(entry);
      keptActivityRanges.keep(client, owner, key, { ...entry, value: { ...entry.value, lifetimeMs: 0 } });
    }
    await show(a.report, true);
    assert.deepEqual(state!.data, original);
    await blocked();
    await show(b.report);
    assert.equal(state!.exportReady, true);
    await show(a.report, true);
    await blocked();
    assert.equal(population.mock.calls.length, 2);
    visibility.mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await blocked();
    assert.equal(population.mock.calls.length, 3);
    await act(async () => held.resolve(fresh));
    assert.equal(population.mock.calls.length, 3);
    assert.deepEqual(reads.mock.calls.map(([value]) => value), [fresh]);
    assert.equal(state!.exportReady, true);
    await state!.exportCsv();
    assert.deepEqual(vi.mocked(client.exportActivityPopulationCsv).mock.calls.map(([value]) => value), [fresh]);
  } finally {
    visibility.mockRestore();
    await act(async () => root.unmount());
  }
});

it.each(["browse", "day", "detail", "logs"])("stops a closed Analytics selection at the held %s read", async stage => {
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
  client.runDetail = vi.fn<ActivityClient["runDetail"]>(async () => {
    if (stage === "detail") await held.promise;
    return RunDetailWireSchema.parse({
      ...detail, runId: row.runId, rowRevision: row.rowRevision, availableSections: ["logs"], captures: undefined, timeline: { events: [], steps: [] },
      header: { ...detail.header, runId: row.runId, workflowId: row.workflowId, traceId: row.traceId, attempt: row.attempt },
    });
  });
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
    const startedRunReads = stage === "detail" || stage === "logs";
    if (startedRunReads) {
      assert.equal(vi.mocked(client.runDetail).mock.calls[0]?.[1], signal);
      assert.equal(vi.mocked(client.runSection).mock.calls[0]?.[2]?.signal, signal);
    }
    await act(async () => root.render(null));
    assert.equal(signal?.aborted, true);
    await act(async () => held.resolve());
    assert.equal(vi.mocked(client.dashboardDay).mock.calls.length, stage === "browse" ? 0 : 1);
    assert.equal(vi.mocked(client.runDetail).mock.calls.length, startedRunReads ? 1 : 0);
    assert.equal(vi.mocked(client.runSection).mock.calls.length, startedRunReads ? 1 : 0);
    await assert.rejects(state!.exportCsv());
    assert.equal(vi.mocked(client.exportActivityPopulationCsv).mock.calls.length, 0);
  } finally {
    held.resolve();
    await act(async () => root.unmount());
  }
});

it("joins a list refresh on reopen and cancels it when the hidden selection changes", async () => {
  const a = selection([{ status: "done" }]), b = selection([{ status: "done", title: "Replacement" }]);
  b.snapshot.token = "ap1.fixture.replacement";
  const client = clientOf(a);
  vi.mocked(client.activityPopulation).mockResolvedValueOnce(a).mockResolvedValue(b);
  const reads = vi.mocked(client.readActivityPopulation);
  const held = Promise.withResolvers<Awaited<ReturnType<ActivityClient["readActivityPopulation"]>>>();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const root = createRoot(document.createElement("div"));
  const browse = { metric: "completed" as const, page: 0 };
  function Probe({ query }: { query?: string }) {
    useActivityWiring(client, a.report, { ...browse, query }, { sources, enabled: true });
    return null;
  }
  try {
    await act(async () => root.render(createElement(Probe)));
    const replacement = { ...browse, query: "Replacement" };
    reads.mockReturnValueOnce(held.promise).mockResolvedValue({ selection: b, browse: browseResult(b, replacement) });
    await act(async () => changeRunData(client, a.report.from));
    const signal = reads.mock.calls[1]?.[2];
    assert.equal(signal?.aborted, false);
    await act(async () => root.render(null));
    await act(async () => root.render(createElement(Probe)));
    assert.equal(reads.mock.calls.length, 2);
    assert.equal(signal?.aborted, false);
    visibility.mockReturnValue("hidden");
    await act(async () => root.render(createElement(Probe, { query: "Replacement" })));
    assert.equal(signal?.aborted, true);
    assert.equal(reads.mock.calls.length, 2);
    await act(async () => held.resolve({ selection: b, browse: browseResult(b, browse) }));
    visibility.mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    assert.equal(reads.mock.calls.length, 3);
    assert.equal(reads.mock.calls[2]?.[1]?.query, "Replacement");
  } finally {
    visibility.mockRestore();
    await act(async () => root.unmount());
  }
});

it("stops a pending run browse before it can start a day read while hidden", async () => {
  const selected = selection(), client = clientOf(selected);
  const browse = { metric: "completed" as const, page: 0, run: selected.population[0].runId };
  const held = Promise.withResolvers<Awaited<ReturnType<ActivityClient["readActivityPopulation"]>>>();
  const policy = { fixture: "served" as const };
  const reads = vi.mocked(client.readActivityPopulation).mockReturnValueOnce(held.promise);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const root = createRoot(document.createElement("div"));
  function Probe() {
    useActivityWiring(client, selected.report, browse, { sources: policy, enabled: true });
    return null;
  }
  try {
    await act(async () => root.render(createElement(Probe)));
    visibility.mockReturnValue("hidden");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    assert.equal(reads.mock.calls[0]?.[2]?.aborted, true);
    await act(async () => held.resolve({ selection: selected, browse: browseResult(selected, browse) }));
    assert.equal(vi.mocked(client.dashboardDay).mock.calls.length, 0);
    await act(async () => root.render(null));
    visibility.mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    assert.equal(reads.mock.calls.length, 1);
  } finally {
    visibility.mockRestore();
    await act(async () => root.unmount());
  }
});

it.each(["changed", "rejected", "changed after success", "expired after success", "changed and expired after success"])("keeps the original Analytics pair when a closed refresh is %s", async reason => {
  const a = selection(), b = selection([{ status: "done", title: "Obsolete" }]), fresh = selection([]);
  b.snapshot.token = "ap1.fixture.obsolete";
  if (reason === "changed and expired after success") fresh.snapshot.expiresAt = fresh.snapshot.generatedAt;
  const client = clientOf(a);
  const population = vi.mocked(client.activityPopulation).mockResolvedValueOnce(a).mockResolvedValueOnce(b).mockResolvedValue(fresh);
  const reads = vi.mocked(client.readActivityPopulation);
  const held = Promise.withResolvers<Awaited<ReturnType<ActivityClient["readActivityPopulation"]>>>();
  const browse = { metric: "completed" as const, page: 0 };
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const root = createRoot(document.createElement("div"));
  const frames: ReturnType<typeof useActivityWiring>[] = [];
  function Probe() {
    frames.push(useActivityWiring(client, a.report, browse, { sources, enabled: true }));
    return null;
  }
  function invalidateClosedPopulation() {
    if (reason !== "changed after success") {
      const key = `${a.report.from}:${a.report.to}`, owner = [client, undefined, client];
      const entry = keptActivityRanges.get(client, owner, key);
      assert.ok(entry);
      assert.equal(entry.value.selection, b);
      assert.equal(entry.value.readVersion, entry.value.revision.version);
      keptActivityRanges.keep(client, owner, key, { ...entry, value: { ...entry.value, lifetimeMs: 0 } });
    }
    if (reason !== "expired after success") changeRunData(client, a.report.to);
  }
  try {
    await act(async () => root.render(createElement(Probe)));
    const original = frames.at(-1)!;
    assert.equal(original.browse?.state, "loaded");
    reads.mockReturnValueOnce(held.promise).mockResolvedValue({ selection: fresh, browse: browseResult(fresh, browse) });
    await act(async () => changeRunData(client, a.report.from));
    const signal = reads.mock.calls[1]?.[2];
    await act(async () => root.render(null));
    changeRunData(client, "2026-08-31");
    assert.equal(signal?.aborted, false);
    if (reason === "changed") {
      changeRunData(client, a.report.to);
      assert.equal(signal?.aborted, true);
      await act(async () => held.resolve({ selection: b, browse: browseResult(b, browse) }));
    } else if (reason === "rejected") {
      await act(async () => held.reject(new Error("closed refresh failed")));
    } else {
      await act(async () => held.resolve({ selection: b, browse: browseResult(b, browse) }));
      invalidateClosedPopulation();
      assert.equal(signal?.aborted, false);
    }
    assert.equal(population.mock.calls.length, 2);
    assert.equal(reads.mock.calls.length, 2);
    visibility.mockReturnValue("hidden");
    frames.length = 0;
    await act(async () => root.render(createElement(Probe)));
    assert.ok(frames.length > 0);
    for (const frame of frames) {
      assert.deepEqual(frame.data, original.data);
      assert.deepEqual(frame.browse, original.browse);
      assert.equal(frame.exportReady, false);
      await assert.rejects(frame.exportCsv());
    }
    assert.equal(vi.mocked(client.exportActivityPopulationCsv).mock.calls.length, 0);
    assert.equal(frames.at(-1)?.reading, true);
    assert.equal(frames.at(-1)?.exportReady, false);
    assert.equal(population.mock.calls.length, 2);
    assert.equal(reads.mock.calls.length, 2);
    visibility.mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    assert.equal(population.mock.calls.length, 3);
    assert.deepEqual(reads.mock.calls.map(([value]) => value), [a, b, fresh]);
    assert.equal(frames.at(-1)?.reading, false);
    assert.equal(frames.at(-1)?.exportReady, true);
    await frames.at(-1)!.exportCsv();
    assert.deepEqual(vi.mocked(client.exportActivityPopulationCsv).mock.calls.map(([value]) => value), [fresh]);
  } finally {
    visibility.mockRestore();
    await act(async () => root.unmount());
  }
});

it("rejoins the pending list refresh while hidden and accepts its original result", async () => {
  const a = selection(), b = selection([{ status: "done", title: "Replacement" }]);
  b.snapshot.token = "ap1.fixture.replacement";
  const client = clientOf(a);
  const population = vi.mocked(client.activityPopulation).mockResolvedValueOnce(a).mockResolvedValue(b);
  const reads = vi.mocked(client.readActivityPopulation);
  const held = Promise.withResolvers<Awaited<ReturnType<ActivityClient["readActivityPopulation"]>>>();
  const browse = { metric: "completed" as const, page: 0 };
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const root = createRoot(document.createElement("div"));
  let state: ReturnType<typeof useActivityWiring>;
  function Probe({ query }: { query?: string }) {
    state = useActivityWiring(client, a.report, { ...browse, query }, { sources, enabled: true });
    return null;
  }
  try {
    await act(async () => root.render(createElement(Probe)));
    const original = state!;
    reads.mockReturnValueOnce(held.promise);
    await act(async () => changeRunData(client, a.report.from));
    const signal = reads.mock.calls[1]?.[2];
    await act(async () => root.render(null));
    visibility.mockReturnValue("hidden");
    await act(async () => root.render(createElement(Probe)));
    assert.equal(signal?.aborted, false);
    assert.deepEqual(state!.data, original.data);
    assert.deepEqual(state!.browse, original.browse);
    assert.equal(state!.pending, true);
    await assert.rejects(state!.exportCsv());
    await act(async () => held.resolve({ selection: b, browse: browseResult(b, browse) }));
    assert.equal(signal?.aborted, false);
    assert.equal(population.mock.calls.length, 2);
    assert.deepEqual(reads.mock.calls.map(([value]) => value), [a, b]);
    assert.equal(state!.pending, false);
    assert.equal(state!.exportReady, true);
    assert.ok(state!.browse?.state === "loaded");
    assert.deepEqual(state!.browse.rows.map(row => row.subject), ["Replacement"]);
    await state!.exportCsv();
    assert.deepEqual(vi.mocked(client.exportActivityPopulationCsv).mock.calls.map(([value]) => value), [b]);
    await act(async () => root.render(createElement(Probe, { query: "Replacement" })));
    assert.equal(reads.mock.calls.length, 2);
    assert.equal(state!.exportReady, false);
  } finally {
    visibility.mockRestore();
    await act(async () => root.unmount());
  }
});
