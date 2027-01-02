// @vitest-environment jsdom
import { DS_STATUS } from "../../../src/dashboard/ds/primitives/status-model.js";
import assert from "node:assert/strict";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { ActivityPopulationSelectionSchema, type ActivityPopulationSelection } from "../../../src/models/dashboard/activity.js";
import { LocalDateSchema } from "../../../src/rules/identity/ids.js";
import { useActivityWiring, type ActivityClient } from "../../../src/dashboard/state/activity-wiring-adapter.js";
import { projectActivityPopulation } from "../../../src/dashboard/state/activity-population.js";
import { projectActivityBrowse } from "../../../src/dashboard/state/activity-browse.js";
import { ActivityView } from "../../../src/dashboard/surfaces/activity/activity-view.js";
import { ERROR_CATALOG } from "../../../src/models/failures/error-catalog.js";
import { DashboardClientError } from "../../../src/dashboard/client/errors.js";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { keptActivityRanges, type RunDataRevision } from "../../../src/dashboard/state/run-data-changes.js";
import { KEPT_DAYS_LIMIT, keptDayFrame, useDashboardDay } from "../../../src/dashboard/state/use-dashboard-day.js";
import { QueueSurfaceWireSchema, UNAVAILABLE_WORKFLOW_LABEL, type DashboardDayWire } from "../../../src/models/dashboard/projection.js";
import { RunDetailSectionResponseSchema, RunDetailWireSchema } from "../../../src/models/dashboard/run-detail.js";
import { FIXTURE_DAY_WIRE, FIXTURE_IDS, FIXTURE_RUN_DETAILS } from "../../support/fixtures/dashboard/fixture-day.js";
import { FIXTURE_START_PICKER_DAY_WIRE } from "../../support/fixtures/dashboard/fixture-start.js";
import { FixtureCommandBinding } from "../../support/helpers/dashboard/command-binding.js";
import { browseResult, changeRunData, clientOf, selection, sources } from "../../support/helpers/dashboard/activity-wiring-fixtures.js";

beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }); });
afterEach(() => vi.unstubAllGlobals());
it("refuses a served detail without exact day membership before reading any logs", async () => {
  const selected = selection([{ status: "done", durationMs: 0 }]);
  const client = clientOf(selected);
  client.dashboardDay = vi.fn(async () => ({ ...FIXTURE_START_PICKER_DAY_WIRE, queueSurfaces: [] }));
  const run = selected.population[0];
  const result = browseResult(selected, { metric: "completed", page: 0, run: run.runId });
  const browse = projectActivityBrowse(client, { selection: selected, result, sources: { fixture: "served" } }, new AbortController().signal);
  await assert.rejects(browse, /The Analytics selection is out of date\. Select the period again\./u);
  assert.equal(vi.mocked(client.runDetail).mock.calls.length, 0);
});

it("opens registered and retained Logs from the same report and labels the retained workflow scope", async () => {
  const retired = "retired-workflow";
  const registeredLabel = "Registered workflow";
  const both = selection([{ status: "done" }, { status: "done", workflowId: retired }]);
  const one = selection([{ status: "done" }]);
  const workflow = one.report.workflows[0];
  const selected = ActivityPopulationSelectionSchema.parse({ ...both, report: { ...both.report, workflows: [
    { ...workflow, registration: { state: "registered", label: registeredLabel, code: "fix", categoryId: "fixture" } },
    { ...workflow, workflowId: retired },
  ], categories: [
    { category: { state: "registered", categoryId: "fixture" }, runs: 1 },
    ...one.report.categories,
  ] }, successfulTiming: [...one.successfulTiming, { ...one.successfulTiming[0], workflowId: retired }] });
  const client = clientOf(selected);
  const fixtureRow = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.runId === FIXTURE_IDS.doneRun);
  assert.ok(fixtureRow);
  const rows = selected.population.map(run => QueueSurfaceWireSchema.parse({ ...fixtureRow, runId: run.runId, workflowId: run.workflowId,
    ...(run.workflowId === retired ? { workflowUnavailable: true } : {}) }));
  client.dashboardDay = vi.fn(async () => ({ ...FIXTURE_DAY_WIRE, queueSurfaces: rows }));
  client.runDetail = vi.fn<ActivityClient["runDetail"]>(async runId => {
    const row = rows.find(row => row.runId === runId);
    assert.ok(row);
    const detail = FIXTURE_RUN_DETAILS[FIXTURE_IDS.doneRun];
    return RunDetailWireSchema.parse({ ...detail, runId, rowRevision: row.rowRevision, availableSections: ["logs"],
      timeline: { events: [], ...(row.workflowUnavailable === true ? {} : { steps: [] }) },
      captures: undefined, header: { ...detail.header, runId, attempt: row.attempt, traceId: row.traceId,
        workflowId: row.workflowId, workflowUnavailable: row.workflowUnavailable } });
  });
  client.runSection = vi.fn<ActivityClient["runSection"]>(async runId => RunDetailSectionResponseSchema.parse({ section: "logs",
    payload: { runId, rows: [], notes: [], nextCursor: { state: "absent", reason: "end-of-page" } } }));
  const policy = { fixture: "served" as const };
  const signal = new AbortController().signal;
  const summary = projectActivityPopulation(selected);
  assert.deepEqual(summary.workflows.map(row => row.label), [registeredLabel, UNAVAILABLE_WORKFLOW_LABEL]);
  assert.deepEqual(summary.analytics?.workflows.map(row => row.label), [registeredLabel, UNAVAILABLE_WORKFLOW_LABEL]);
  for (const [index, run] of selected.population.entries()) {
    const label = index === 0 ? registeredLabel : UNAVAILABLE_WORKFLOW_LABEL;
    const result = await projectActivityBrowse(client, { selection: selected,
      result: browseResult(selected, { metric: "completed", page: 0, workflow: run.workflowId, run: run.runId }), sources: policy }, signal);
    assert.ok(result.state === "loaded");
    assert.equal(result.workflowLabel, label);
    assert.equal(result.rows[0]?.workflowLabel, label);
    assert.equal(result.run?.id, run.runId);
    assert.equal(result.run?.workflowLabel, label);
  }
  assert.deepEqual(vi.mocked(client.runDetail).mock.calls.map(([id]) => id), selected.population.map(row => row.runId));
});

it("renders an invalid browse as a named refusal and revokes export after unmount", async () => {
  const selected = selection([]); const client = clientOf(selected);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  let state: ReturnType<typeof useActivityWiring>;
  function Scene() {
    state = useActivityWiring(client, selected.report, { metric: "completed", page: -1 }, { sources, enabled: true });
    return null;
  }
  try {
    await act(async () => root.render(createElement(Scene)));
    assert.deepEqual(state!.browse, { state: "unavailable", reason: ERROR_CATALOG.ACTIVITY_POPULATION_BROWSE_INVALID.text });
    assert.equal(vi.mocked(client.readActivityPopulation).mock.calls.length, 0);
    await assert.rejects(state!.exportCsv(), /The Analytics selection is out of date\. Select the period again\./u);
    const exported = state!.exportCsv;
    await act(async () => root.unmount());
    await assert.rejects(exported(), /The Analytics selection is out of date\. Select the period again\./u);
    assert.equal(vi.mocked(client.exportActivityPopulationCsv).mock.calls.length, 0);
  } finally { host.remove(); }
});

it("never paints unknown or warning completion evidence as verified", async () => {
  for (const readback of [null, false]) {
    const selected = selection([{ status: "done", durationMs: 0, readback, receiptResult: readback === false ? "done-with-warnings" : null }]);
    const report = projectActivityPopulation(selected);
    const run = report.runs?.[0]; assert.ok(run);
    const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ActivityView, {
        data: { state: "loaded", report }, period: { range: report.range, today: selected.report.to, onRange: () => {} },
        browsing: { selection: { metric: "outstanding", page: 0 }, onSelection: () => {}, browse: { state: "loaded", total: 1, totalMatches: 1, start: 0, rows: [run] } },
      })));
      const statusTitles = [...host.querySelectorAll("[data-hover-label]")].map(element => element.getAttribute("data-hover-label"));
      assert.equal(statusTitles.includes(DS_STATUS.verifiedDone.meaning), false);
      assert.equal(statusTitles.includes(DS_STATUS.doneWarnings.meaning), true);
      assert.match(host.textContent ?? "", /Done/);
      assert.equal(run.readback, readback);
    } finally { await act(async () => root.unmount()); host.remove(); }
  }
});

it("serves a revisit from the kept report; a run change inside the range refreshes it behind the same numbers, and a failed refresh gates export", async () => {
  const selected = selection(), client = clientOf(selected);
  const held = Promise.withResolvers<ActivityPopulationSelection>();
  let state: ReturnType<typeof useActivityWiring> | undefined;
  function Probe() {
    state = useActivityWiring(client, { from: selected.report.from, to: selected.report.to }, null, { sources, enabled: true });
    return null;
  }
  const current = () => state;
  const root = createRoot(document.createElement("div"));
  changeRunData(client, "2026-08-31");
  try {
    await act(async () => root.render(createElement(Probe)));
    const first = current()?.data; assert.ok(first?.state === "loaded");
    await act(async () => root.render(null));
    await act(async () => root.render(createElement(Probe)));
    const revisit = current()?.data; assert.ok(revisit?.state === "loaded"); assert.deepEqual(revisit.report, first.report);
    assert.equal(vi.mocked(client.activityPopulation).mock.calls.length, 1);
    assert.equal(current()?.reading, false); assert.equal(current()?.exportReady, true);
    await act(async () => root.render(null));
    changeRunData(client, selected.report.from);
    vi.mocked(client.activityPopulation).mockImplementationOnce(() => held.promise);
    await act(async () => root.render(createElement(Probe)));
    const refreshing = current()?.data; assert.ok(refreshing?.state === "loaded"); assert.deepEqual(refreshing.report, first.report);
    assert.equal(vi.mocked(client.activityPopulation).mock.calls.length, 2);
    assert.equal(current()?.reading, true);
    await assert.rejects(current()!.exportCsv());
    await act(async () => held.reject(new Error("synthetic offline")));
    const failed = current()?.data; assert.ok(failed?.state === "loaded"); assert.deepEqual(failed.report, first.report);
    assert.equal(current()?.reading, false);
    assert.equal(current()?.notice, ERROR_CATALOG.DASHBOARD_READ_FAILED.text); await assert.rejects(current()!.exportCsv());
  } finally { act(() => root.unmount()); }
});

it("reads each range once: A, B, A makes two reads, and a change on a day re-reads only the ranges holding it", async () => {
  const wide = selection(), narrow = selection([{ status: "done", durationMs: 0 }], "2026-08-02");
  const client = clientOf(wide);
  client.activityPopulation = vi.fn(async (from: string) => from === wide.report.from ? wide : narrow);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  let state: ReturnType<typeof useActivityWiring>;
  function Scene({ range }: { range: { from: string; to: string } }) {
    state = useActivityWiring(client, range, null, { sources, enabled: true });
    return null;
  }
  const calls = () => vi.mocked(client.activityPopulation).mock.calls.length;
  const total = () => { const data = state.data; if (data.state !== "loaded") throw new Error(`loaded expected, got ${data.state}`); return data.report.total; };
  const A = wide.report, B = { from: "2026-08-02", to: wide.report.to };
  changeRunData(client, "2026-08-31");
  try {
    await act(async () => root.render(createElement(Scene, { range: A })));
    await act(async () => root.render(createElement(Scene, { range: B })));
    assert.equal(calls(), 2); assert.equal(total(), 1);
    await act(async () => root.render(createElement(Scene, { range: A })));
    assert.equal(calls(), 2); assert.equal(total(), 3); assert.equal(state!.reading, false);
    await act(async () => root.render(createElement(Scene, { range: B })));
    assert.equal(calls(), 2);
    await act(async () => changeRunData(client, A.from));
    assert.equal(calls(), 2);
    await act(async () => root.render(createElement(Scene, { range: A })));
    assert.equal(calls(), 3);
    await act(async () => root.render(createElement(Scene, { range: B })));
    await act(async () => changeRunData(client, B.to));
    assert.equal(calls(), 4);
    await act(async () => root.render(createElement(Scene, { range: A })));
    assert.equal(calls(), 5);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("refreshes a kept Activity report after a status-only Queue change on an evicted day", async () => {
  const initial = selection([{ status: "queued" }]), updated = selection([{ status: "running" }]);
  const { day, runId } = initial.population[0];
  const [row] = FIXTURE_DAY_WIRE.queueSurfaces; assert.ok(row);
  const counts = [{ day: LocalDateSchema.parse(day), count: 1 }];
  let subscription: Parameters<DashboardClient["subscribeDay"]>[0] | undefined;
  const activityPopulation = vi.fn<DashboardClient["activityPopulation"]>(async () => initial);
  const client: DashboardClient = { ...createDashboardClient({ baseUrl: "http://fixture.test" }), ...clientOf(initial), activityPopulation,
    subscribeDay: input => { subscription = input; return { select() {}, close() {} }; } };
  let state: ReturnType<typeof useActivityWiring> | undefined;
  function ActivityProbe() {
    state = useActivityWiring(client, initial.report, null, { sources, enabled: true });
    return null;
  }
  function QueueProbe({ day }: { day: string }) { useDashboardDay(day); return null; }
  const root = createRoot(document.createElement("div"));
  const show = (child: ReactElement) => act(async () => root.render(createElement(DashboardClientProvider, { client, children: child })));
  const serve = async (day: string, queueSurfaces: DashboardDayWire["queueSurfaces"]) => {
    await show(createElement(QueueProbe, { day }));
    const active = subscription;
    assert.ok(active?.day === day);
    await act(async () => active.onDay({ ...FIXTURE_DAY_WIRE, day: LocalDateSchema.parse(day), monthCounts: counts, queueSurfaces }));
  };
  const reportStatus = () => state?.data.state === "loaded" ? state.data.report.runs?.[0]?.status : undefined;
  try {
    await serve(day, [{ ...row, runId, status: "queued" }]);
    await show(createElement(ActivityProbe));
    assert.equal(reportStatus(), "queued");
    for (let index = 0; index <= KEPT_DAYS_LIMIT; index++) await serve(`2026-08-${20 + index}`, []);
    assert.equal(keptDayFrame(client, undefined, undefined, day), undefined);
    const retained: RunDataRevision[] = [];
    keptActivityRanges.forEach(client, entry => { retained.push(entry.value.revision); });
    assert.deepEqual(retained.map(({ from, to }) => ({ from, to })), [{ from: initial.report.from, to: initial.report.to }]);
    await show(createElement(ActivityProbe));
    assert.equal(activityPopulation.mock.calls.length, 1);

    activityPopulation.mockResolvedValueOnce(updated);
    await serve(day, [{ ...row, runId, status: "running" }]);
    await show(createElement(ActivityProbe));
    assert.equal(activityPopulation.mock.calls.length, 2);
    assert.equal(reportStatus(), "running");
  } finally { await act(async () => root.unmount()); }
});

it("keeps the exact report rendered while the first browse is held and gates export", async () => {
  const selected = selection([{ status: "done", durationMs: 2300 }]);
  const client = clientOf(selected);
  const held = Promise.withResolvers<Awaited<ReturnType<ActivityClient["readActivityPopulation"]>>>();
  client.readActivityPopulation = vi.fn(() => held.promise);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  let state: ReturnType<typeof useActivityWiring>;
  function Scene() {
    state = useActivityWiring(client, selected.report, { metric: "completed", page: 0 }, { sources, enabled: true });
    return createElement(ActivityView, {
      data: state.data, pending: state.pending, notice: state.notice,
      browsing: { selection: { metric: "completed", page: 0 }, onSelection: () => {}, browse: state.browse },
      period: { range: selected.report, today: selected.report.to, onRange: () => {} },
    });
  }
  try {
    await act(async () => root.render(createElement(Scene)));
    assert.equal(vi.mocked(client.readActivityPopulation).mock.calls.length, 1);
    assert.deepEqual(state!.data, { state: "loaded", report: projectActivityPopulation(selected) });
    assert.ok(host.querySelector('section[aria-label="Analytics runs"]'));
    assert.equal(host.querySelector('a[aria-label^="Open run for"]') === null, true);
    assert.equal(state!.pending, true); assert.equal(state!.browse, undefined); assert.equal(state!.exportReady, false);
    await assert.rejects(state!.exportCsv());
    await act(async () => held.resolve({ selection: selected, browse: browseResult(selected, { metric: "completed", page: 0 }) }));
    assert.equal(state!.pending, false); assert.equal(state!.exportReady, true);
    assert.equal(host.querySelectorAll('a[aria-label^="Open run for"]').length, 1);
    await state!.exportCsv();
  } finally { act(() => root.unmount()); host.remove(); }
});

it("refuses an in-flight export after same-client authority replacement loads another snapshot", async () => {
  const a = selection([{ status: "done", durationMs: 1000 }]);
  const b = selection([{ status: "done", durationMs: 4300 }, { status: "failed" }]);
  const client = clientOf(a);
  const replacement = Promise.withResolvers<ActivityPopulationSelection>();
  const held = Promise.withResolvers<Awaited<ReturnType<ActivityClient["exportActivityPopulationCsv"]>>>();
  client.exportActivityPopulationCsv = vi.fn(() => held.promise);
  const root = createRoot(document.createElement("div"));
  let state: ReturnType<typeof useActivityWiring>;
  function Probe() {
    state = useActivityWiring(client, a.report, null, { sources, enabled: true });
    return null;
  }
  const render = (nowIso: string) => createElement(DashboardClientProvider, { client: client as DashboardClient, children: createElement(FixtureCommandBinding, { actorId: "local-operator", nowIso, children: createElement(Probe) }) });
  try {
    await act(async () => root.render(render("2026-08-07T12:00:00.000Z")));
    assert.deepEqual(state!.data, { state: "loaded", report: projectActivityPopulation(a) });
    const exportingA = state!.exportCsv();
    const outcome = exportingA.then(() => undefined, (error: unknown) => error);
    vi.mocked(client.activityPopulation).mockReturnValueOnce(replacement.promise);
    await act(async () => root.render(render("2026-08-07T12:01:00.000Z")));
    assert.equal(state!.data.state, "loading");
    assert.equal(state!.exportReady, false);
    await act(async () => replacement.resolve(b));
    assert.deepEqual(state!.data, { state: "loaded", report: projectActivityPopulation(b) });
    assert.equal(vi.mocked(client.activityPopulation).mock.calls.length, 2);
    await act(async () => held.resolve({ bytes: new ArrayBuffer(0), filename: "old-a.csv", mediaType: "text/csv" }));
    const error = await outcome;
    assert.ok(error instanceof DashboardClientError);
    assert.equal(error.code, "ACTIVITY_SNAPSHOT_STALE_OR_SELECTION_MISMATCH");
    assert.equal(vi.mocked(client.exportActivityPopulationCsv).mock.calls.length, 1);
    assert.equal(vi.mocked(client.exportActivityPopulationCsv).mock.calls[0]?.[0], a);
  } finally { act(() => root.unmount()); }
});

it("retains a coherent completed report and browse across population refresh, failure and revisit, then promotes together", async () => {
  const a = selection([{ status: "done", durationMs: 1000 }]);
  const b = selection([{ status: "done", durationMs: 4300, title: "Refreshed person" }, { status: "failed" }]);
  b.snapshot.token = "ap1.fixture.refreshed";
  const client = clientOf(a);
  const browse = { metric: "completed" as const, page: 0 };
  const cancelled = Promise.withResolvers<Awaited<ReturnType<ActivityClient["readActivityPopulation"]>>>();
  const hidden = Promise.withResolvers<Awaited<ReturnType<ActivityClient["readActivityPopulation"]>>>();
  const replacement = Promise.withResolvers<Awaited<ReturnType<ActivityClient["readActivityPopulation"]>>>();
  client.activityPopulation = vi.fn().mockResolvedValueOnce(a).mockResolvedValue(b);
  const bSignals: (AbortSignal | undefined)[] = [];
  client.readActivityPopulation = vi.fn<ActivityClient["readActivityPopulation"]>(async (input, _browse, signal) => {
    if (input === a) return { selection: a, browse: browseResult(a, browse) };
    assert.equal(input, b);
    bSignals.push(signal);
    if (bSignals.length === 1) return cancelled.promise;
    if (bSignals.length === 2) return hidden.promise;
    if (bSignals.length === 3) return replacement.promise;
    return { selection: b, browse: browseResult(b, browse) };
  });
  const host = document.createElement("div"); const root = createRoot(host);
  changeRunData(client, "2026-08-31");
  let state: ReturnType<typeof useActivityWiring>;
  function Probe() {
    state = useActivityWiring(client, a.report, browse, { sources, enabled: true });
    return createElement(ActivityView, {
      data: state.data, pending: state.pending, blocked: !state.exportReady, notice: state.notice,
      browsing: { selection: browse, onSelection: () => {}, browse: state.browse }, period: { range: a.report, today: a.report.to, onRange: () => {} },
    });
  }
  const render = (show: boolean, nowIso = "2026-08-07T12:00:00.000Z") => createElement(DashboardClientProvider, { client: client as DashboardClient, children: createElement(FixtureCommandBinding, { actorId: "local-operator", nowIso, children: show ? createElement(Probe) : null }) });
  try {
    await act(async () => root.render(render(true)));
    const firstReport = state!.data, firstBrowse = state!.browse;
    assert.equal(firstReport.state, "loaded"); assert.ok(firstBrowse?.state === "loaded");
    const text = host.querySelector("table")?.textContent;
    await act(async () => root.render(render(false)));
    changeRunData(client, a.report.from);
    await act(async () => root.render(render(true)));
    assert.equal(bSignals.length, 1);
    const original = bSignals[0];
    assert.equal(original?.aborted, false);
    assert.deepEqual(state!.data, firstReport); assert.deepEqual(state!.browse, firstBrowse);
    assert.equal(host.querySelector("table")?.textContent, text);
    assert.equal(host.querySelector('[data-slot="skeleton"]') === null, true);
    assert.equal(state!.pending, true); assert.equal(state!.exportReady, false);
    await assert.rejects(state!.exportCsv());
    await act(async () => root.render(render(false)));
    assert.equal(original?.aborted, true);
    await act(async () => root.render(render(true)));
    assert.equal(bSignals.length, 2);
    assert.notEqual(bSignals[1], original);
    assert.equal(bSignals[1]?.aborted, false);
    await act(async () => cancelled.resolve({ selection: b, browse: browseResult(b, browse) }));
    assert.equal(state!.pending, true);
    assert.deepEqual(state!.data, firstReport); assert.deepEqual(state!.browse, firstBrowse);
    assert.equal(host.querySelector("table")?.textContent, text);
    assert.equal(host.querySelector('[data-slot="skeleton"]') === null, true);
    await assert.rejects(state!.exportCsv());
    {
      using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      assert.equal(bSignals[1]?.aborted, false);
      await act(async () => hidden.resolve({ selection: b, browse: browseResult(b, browse) }));
      assert.ok(visibility.mock.calls.length > 0);
      await act(async () => root.render(render(false)));
    }
    await act(async () => root.render(render(true)));
    assert.equal(bSignals.length, 3);
    assert.equal(bSignals[2]?.aborted, false);
    assert.equal(state!.pending, true);
    assert.equal(state!.exportReady, false);
    await act(async () => replacement.reject(new Error("synthetic replacement browse failed")));
    assert.deepEqual(state!.data, firstReport); assert.deepEqual(state!.browse, firstBrowse);
    assert.equal(state!.notice, ERROR_CATALOG.DASHBOARD_READ_FAILED.text);
    assert.equal(state!.pending, false); assert.equal(state!.exportReady, false);
    assert.equal(host.querySelectorAll('a[aria-label^="Open run for"], table').length, 0);
    assert.deepEqual([...host.querySelectorAll('[role="alert"]')].map(alert => alert.textContent),
      [`Could not load Analytics ${ERROR_CATALOG.DASHBOARD_READ_FAILED.text}`]);
    await act(async () => root.render(render(false)));
    await act(async () => root.render(render(true)));
    assert.equal(bSignals.length, 4);
    assert.deepEqual(state!.data, { state: "loaded", report: projectActivityPopulation(b) });
    assert.equal(state!.browse?.state, "loaded"); assert.match(host.textContent ?? "", /Refreshed person/);
    assert.equal(host.querySelectorAll('a[aria-label^="Open run for Refreshed person"]').length, 1);
    assert.equal(state!.exportReady, true);
    browse.page = -1;
    await act(async () => root.render(render(true)));
    assert.deepEqual(state!.browse, { state: "unavailable", reason: ERROR_CATALOG.ACTIVITY_POPULATION_BROWSE_INVALID.text });
    assert.equal(state!.exportReady, false);
    browse.page = 0;
    client.activityPopulation = vi.fn(() => new Promise<ActivityPopulationSelection>(() => {}));
    await act(async () => root.render(render(true, "2026-08-07T12:01:00.000Z")));
    assert.equal(state!.data.state, "loading"); assert.equal(state!.browse, undefined);
    assert.doesNotMatch(host.textContent ?? "", /Person 1|Refreshed person/);
  } finally { act(() => root.unmount()); }
});
