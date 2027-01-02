// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { ActivityPopulationSelectionSchema, type ActivityPopulationSelection, type ActivityPopulationBrowse } from "../../../src/models/dashboard/activity.js";
import { canonicalJsonStringify } from "../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../src/rules/validation/sha256.js";
import { RunIdSchema } from "../../../src/rules/identity/ids.js";
import { useActivityWiring, type ActivityClient } from "../../../src/dashboard/state/activity-wiring-adapter.js";
import { projectActivityPopulation } from "../../../src/dashboard/state/activity-population.js";
import { projectActivityBrowse } from "../../../src/dashboard/state/activity-browse.js";
import { ActivityView } from "../../../src/dashboard/surfaces/activity/activity-view.js";
import { ERROR_CATALOG } from "../../../src/models/failures/error-catalog.js";
import { DashboardClientError } from "../../../src/dashboard/client/errors.js";
import { ActivityReport } from "../../../src/dashboard/surfaces/activity/activity.js";
import { browseResult, changeRunData, clientOf, mountRunsRetry, selection, sources } from "../../support/helpers/dashboard/activity-wiring-fixtures.js";

beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }); });
afterEach(() => vi.unstubAllGlobals());
it("preserves full populations, successful root timing, all-terminal duration, null evidence and separate transaction environments", () => {
  const full = selection();
  const projected = projectActivityPopulation(full);
  assert.equal(projected.total, 3); assert.equal(projected.completed, 1); assert.equal(projected.outstanding, 1);
  assert.equal(projected.duration.totalSeconds, 42); assert.equal(projected.duration.measured, 2);
  assert.deepEqual(projected.workflows[0]?.successfulTiming, { totalSeconds: 0, measured: 1, unmeasured: 0 });
  assert.deepEqual(projected.evidence, { verified: null, unread: null });
  assert.deepEqual(projected.transactions.map(row => [row.environment, row.count]), [["production", 2], ["test", 1]]);
  const child = projectActivityPopulation(selection([{ status: "done", durationMs: 1000, parentRunId: RunIdSchema.parse("11111111-1111-4111-8111-111111111111") }]));
  assert.equal(child.workflows[0]?.completed, 1); assert.equal(child.durationWorkflows?.[0]?.completed, 0);
  const missing = projectActivityPopulation(selection([{ status: "done", durationMs: null }]));
  assert.equal(missing.duration.totalSeconds, null); assert.deepEqual(missing.workflows[0]?.successfulTiming, { totalSeconds: null, measured: 0, unmeasured: 1 });
  const empty = projectActivityPopulation(selection([]));
  assert.equal(empty.total, 0); assert.equal(empty.duration.totalSeconds, 0); assert.equal(empty.duration.measured, 0); assert.equal(empty.duration.unmeasured, 0);
  assert.equal(missing.duration.unmeasured, 1);
  assert.equal(projected.runs?.[0]?.readback, null);
});
it("combines failure codes across workflows for the global most common failure", async () => {
  const buckets = [{ workflowId: "one", code: "A", runs: 3 }, { workflowId: "two", code: "A", runs: 2 }, { workflowId: "three", code: "B", runs: 4 }];
  const base = selection(buckets.flatMap(bucket => Array.from({ length: bucket.runs }, () => ({ workflowId: bucket.workflowId, status: "failed" as const }))));
  const workflow = base.report.workflows[0]; assert.ok(workflow);
  const { snapshot: reportSnapshot, ...baseReport } = base.report;
  const report = { ...baseReport,
    workflows: buckets.map(bucket => ({ ...workflow, workflowId: bucket.workflowId, runs: bucket.runs, failed: bucket.runs, needsAttention: bucket.runs,
      outcomes: { done: 0, failed: bucket.runs, attention: 0 },
      days: [{ day: "2026-08-03", runs: bucket.runs, outcomes: { done: 0, failed: bucket.runs, attention: 0 }, typicalTime: workflow.typicalMedian }],
      failedAt: [{ state: "unavailable" as const, reason: "the failed run has no task span that records the step where it failed", runs: bucket.runs }],
    })),
    failures: buckets.map(bucket => ({ ...bucket, sentence: `Synthetic failure ${bucket.code}`, registration: workflow.registration, transient: 0, sample: base.population.filter(row => row.workflowId === bucket.workflowId).map(row => row.runId) })) };
  const successfulTiming = buckets.map(bucket => ({ workflowId: bucket.workflowId, totalMs: null, measured: 0, unmeasured: 0 }));
  const reportDigest = sha256Hex(canonicalJsonStringify(report));
  const selected = ActivityPopulationSelectionSchema.parse({ ...base, report: { ...report, snapshot: { ...reportSnapshot, reportDigest } }, successfulTiming,
    snapshot: { ...base.snapshot, reportDigest, populationDigest: sha256Hex(canonicalJsonStringify({ population: base.population, successfulTiming })) } });
  const projected = projectActivityPopulation(selected);
  assert.deepEqual(projected.failures, [{ label: "A", runs: 5 }, { label: "B", runs: 4 }]);
  assert.deepEqual(selected.report.failures.map(row => [row.workflowId, row.code, row.runs]), [["one", "A", 3], ["two", "A", 2], ["three", "B", 4]]);
  const host = document.createElement("div"); const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(ActivityView, { data: { state: "loaded", report: projected }, period: { range: projected.range, today: selected.report.to, onRange: () => {} } })));
    assert.equal(projected.analytics.typicalSeconds, selected.report.typicalMedian.medianMs.state === "present" ? selected.report.typicalMedian.medianMs.value / 1000 : null);
    assert.deepEqual(projected.analytics.assistant.messages, selected.report.assistantMessages.days.map(row => ({ date: row.day, count: row.count })));
    assert.deepEqual(projected.analytics.assistant.actions, selected.report.assistantActions.days.map(row => ({ date: row.day, proposed: row.proposed })));
    assert.doesNotMatch(host.textContent ?? "", /Why runs failed/);
  } finally { await act(async () => root.unmount()); }
});
it("uses authoritative page rows once and refuses fixture logs for served identities", async () => {
  const selected = selection(Array.from({ length: 21 }, () => ({ status: "done" as const, durationMs: 1000 })));
  const client = clientOf(selected);
  const browse = browseResult(selected, { metric: "completed", page: 1, sort: { column: "duration", direction: "descending" } });
  const result = await projectActivityBrowse(client, { selection: selected, result: browse, sources }, new AbortController().signal);
  assert.equal(result.state, "loaded"); if (result.state !== "loaded") throw new Error("loaded expected");
  assert.equal(result.totalMatches, 21); assert.equal(result.start, 20); assert.equal(result.rows.length, 1);
  const run = selected.population[0];
  const refused = await projectActivityBrowse(client, { selection: selected, result: browseResult(selected, { metric: "completed", page: 0, run: run.runId }), sources }, new AbortController().signal);
  assert.deepEqual(refused, { state: "unavailable", reason: ERROR_CATALOG.LOGS_UNAVAILABLE_TITLE.text });
  assert.equal(vi.mocked(client.runDetail).mock.calls.length, 0);
});
it("retains search focus and stale rows while superseding browse requests, guards export and binds the settled selection", async () => {
  const selected = selection([{ status: "done", durationMs: 0 }, { status: "done", durationMs: 1000 }]);
  const client = clientOf(selected);
  const pending: { browse: ActivityPopulationBrowse; resolve: (value: Awaited<ReturnType<ActivityClient["readActivityPopulation"]>>) => void }[] = [];
  const immediate = client.readActivityPopulation.bind(client);
  client.readActivityPopulation = vi.fn<ActivityClient["readActivityPopulation"]>((input, browse, signal) => browse?.query ? new Promise<Awaited<ReturnType<ActivityClient["readActivityPopulation"]>>>(resolve => pending.push({ browse, resolve })) : immediate(input, browse, signal));
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  let state: ReturnType<typeof useActivityWiring>;
  function Scene() {
    const [browse, setBrowse] = useState<import("../../../src/dashboard/surfaces/activity/activity-drilldown-model.js").ActivityBrowse | null>({ metric: "completed", page: 0 });
    state = useActivityWiring(client, selected.report, browse, { sources, enabled: true });
    return createElement(ActivityView, {
      data: state.data, pending: state.pending, notice: state.notice, browsing: { selection: browse, onSelection: setBrowse, browse: state.browse },
      period: { range: selected.report, today: selected.report.to, onRange: () => {} },
    });
  }
  try {
    await act(async () => root.render(createElement(Scene)));
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Search runs"]'); assert.ok(input); await act(async () => input.focus());
    const change = async (value: string) => act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
    await change("Person 1");
    assert.equal(document.activeElement === input, true); assert.equal(host.querySelector('input[aria-label="Search runs"]') === input, true);
    assert.match(host.textContent ?? "", /Refreshing Analytics selection/);
    assert.equal(host.querySelectorAll('a[aria-label^="Open run for"][aria-disabled="true"]').length, 2);
    await assert.rejects(state!.exportCsv(), (error: unknown) => error instanceof DashboardClientError && error.code === "ACTIVITY_SNAPSHOT_STALE_OR_SELECTION_MISMATCH");
    await change("Person 2");
    assert.equal(pending.length, 2);
    await act(async () => pending[1].resolve({ selection: selected, browse: browseResult(selected, pending[1].browse) }));
    assert.equal(document.activeElement === input, true);
    assert.deepEqual([...host.querySelectorAll('a[aria-label^="Open run for"]')].map(run => [run.getAttribute("aria-label"), run.textContent]), [[`Open run for Person 2, ${selected.population[1].runId}`, `Person 2${selected.population[1].runId}`]]);
    await act(async () => pending[0].resolve({ selection: selected, browse: browseResult(selected, pending[0].browse) }));
    assert.deepEqual([...host.querySelectorAll('a[aria-label^="Open run for"]')].map(run => [run.getAttribute("aria-label"), run.textContent]), [[`Open run for Person 2, ${selected.population[1].runId}`, `Person 2${selected.population[1].runId}`]]);
    await state!.exportCsv(); assert.equal(vi.mocked(client.exportActivityPopulationCsv).mock.calls[0]?.[0], selected);
  } finally { await act(async () => root.unmount()); host.remove(); }
});
it("starts one cold population request under the dashboard's Strict Mode", async () => {
  const selected = selection();
  const client = clientOf(selected);
  const host = document.createElement("div");
  const root = createRoot(host);
  let state: ReturnType<typeof useActivityWiring> | undefined;
  function Scene() {
    state = useActivityWiring(client, { from: selected.report.from, to: selected.report.to }, null, { sources, enabled: true });
    return null;
  }
  try {
    await act(async () => root.render(createElement(StrictMode, null, createElement(Scene))));
    assert.equal(vi.mocked(client.activityPopulation).mock.calls.length, 1);
    assert.equal(vi.mocked(client.activityPopulation).mock.calls[0]?.[2]?.aborted, false);
    assert.equal(state?.exportReady, true);
  } finally { await act(async () => root.unmount()); }
});

it("keeps initial loading, read refusal, empty success and client replacement separate", async () => {
  const selected = selection([]);
  const client = clientOf(selected);
  const resolvers: ((value: ActivityPopulationSelection) => void)[] = [];
  client.activityPopulation = vi.fn(() => new Promise<ActivityPopulationSelection>(resolve => resolvers.push(resolve)));
  const failing = clientOf(selected);
  failing.activityPopulation = vi.fn(async () => { throw new DashboardClientError({ kind: "http", code: "ACTIVITY_SNAPSHOT_INVALID_OR_EXPIRED", message: "private detail", status: 409 }); });
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  let state: ReturnType<typeof useActivityWiring>;
  function Scene({ current }: { current: ActivityClient }) {
    state = useActivityWiring(current, selected.report, null, { sources, enabled: true });
    return null;
  }
  try {
    await act(async () => root.render(createElement(Scene, { current: client })));
    assert.equal(state!.data.state, "loading");
    await act(async () => root.render(createElement(Scene, { current: failing })));
    assert.deepEqual(state!.data, { state: "unavailable", reason: ERROR_CATALOG.ACTIVITY_SNAPSHOT_INVALID_OR_EXPIRED.text });
    await act(async () => root.render(createElement(Scene, { current: client })));
    await act(async () => resolvers[0](selected));
    assert.equal(state!.data.state, "loading");
    await act(async () => resolvers[1](selected));
    const current = (): ReturnType<typeof useActivityWiring> => state;
    const loaded = current().data;
    assert.equal(loaded.state, "loaded");
    if (loaded.state !== "loaded") throw new Error("loaded expected");
    assert.equal(loaded.report.total, 0);
    const oldExport = state!.exportCsv;
    await act(async () => root.render(createElement(Scene, { current: failing })));
    await assert.rejects(oldExport(), /The Analytics selection is out of date\. Select the period again\./u);
    assert.equal(vi.mocked(client.exportActivityPopulationCsv).mock.calls.length, 0);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("holds the settled report, with export refused, while another range loads, and blanks only on a cold read", async () => {
  const first = selection();
  const requested = { from: "2026-08-02", to: "2026-08-07" };
  const second = selection([{ status: "done", durationMs: 0 }], requested.from);
  const range = () => { const data = current().data; if (data.state !== "loaded") throw new Error(`loaded expected, got ${data.state}`); return data.report.range; };
  const client = clientOf(first);
  const resolvers: ((value: ActivityPopulationSelection) => void)[] = [];
  client.activityPopulation = vi.fn(() => new Promise<ActivityPopulationSelection>(resolve => resolvers.push(resolve)));
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  let state: ReturnType<typeof useActivityWiring>;
  const current = (): ReturnType<typeof useActivityWiring> => state;
  const total = () => { const data = current().data; if (data.state !== "loaded") throw new Error(`loaded expected, got ${data.state}`); return data.report.total; };
  function Scene({ range }: { range: { from: string; to: string } }) {
    state = useActivityWiring(client, range, null, { sources, enabled: true });
    return null;
  }
  try {
    await act(async () => root.render(createElement(Scene, { range: first.report })));
    assert.equal(current().data.state, "loading");
    await act(async () => resolvers[0](first));
    assert.equal(total(), 3);
    assert.equal(current().exportReady, true);
    await act(async () => root.render(createElement(Scene, { range: requested })));
    assert.equal(total(), 3);
    assert.deepEqual(range(), { from: first.report.from, to: first.report.to });
    assert.equal(current().exportReady, false);
    await assert.rejects(current().exportCsv(), /The Analytics selection is out of date\. Select the period again\./u);
    assert.equal(vi.mocked(client.exportActivityPopulationCsv).mock.calls.length, 0);
    await act(async () => resolvers[1](second));
    assert.equal(total(), 1);
    assert.deepEqual(range(), requested);
    assert.equal(current().exportReady, true);
    await current().exportCsv();
    assert.deepEqual(vi.mocked(client.exportActivityPopulationCsv).mock.calls.map(([exported]) => [exported.snapshot.from, exported.snapshot.to]), [[requested.from, requested.to]]);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("a cold view with no client and no command binding is unavailable and holds nothing", async () => {
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  let state: ReturnType<typeof useActivityWiring>;
  function Scene() {
    state = useActivityWiring(undefined, { from: "2026-08-01", to: "2026-08-07" }, null, { sources, enabled: true });
    return null;
  }
  try {
    await act(async () => root.render(createElement(Scene)));
    assert.deepEqual(state!.data, { state: "unavailable", reason: ERROR_CATALOG.DASHBOARD_READ_FAILED.text });
    assert.equal(state!.exportReady, false);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("uses the served calendar for the product producer and never substitutes workflow fixture detail", async () => {
  const selected = selection([{ status: "done", durationMs: 0 }]);
  const client = clientOf(selected);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(ActivityReport, { client, today: "2026-08-07", range: "", onRange: () => {}, workflowSources: sources })));
    assert.deepEqual(vi.mocked(client.activityPopulation).mock.calls[0]?.slice(0, 2), ["2026-08-01", "2026-08-07"]);
    assert.match(host.querySelector('section[aria-label="Runs"] dl')?.textContent ?? "", /^Runs1Done/);
    const details = host.querySelector<HTMLButtonElement>('button[aria-label^="Show "]'); assert.ok(details);
    await act(async () => details.click());
    const openRuns = [...host.querySelectorAll<HTMLButtonElement>("button")].find(link => link.textContent?.trim() === "Open runs"); assert.ok(openRuns);
    await act(async () => openRuns.click());
    const run = host.querySelector<HTMLAnchorElement>('a[aria-label^="Open run for"]');
    assert.ok(run);
    await act(async () => run.click());
    assert.match(host.textContent ?? "", /Logs unavailable/);
    assert.equal(host.querySelector('section[aria-label="Selected run logs"]') === null, true);
    assert.equal(vi.mocked(client.runDetail).mock.calls.length, 0);
  } finally { await act(async () => root.unmount()); host.remove(); }
});
it.each(["browse refusal", "hidden run"] as const)("settles repeated Runs Retry through served activity wiring: %s", async mode => {
  const selected = selection([{ status: "done", durationMs: 1000 }]);
  const hidden = mode === "hidden run";
  const browse = { metric: "completed" as const, page: 0, ...(hidden ? { run: selected.population[0].runId } : {}) };
  const client = clientOf(selected);
  const population = vi.mocked(client.activityPopulation);
  const read = vi.mocked(client.readActivityPopulation);
  if (!hidden) read.mockRejectedValueOnce(new Error("synthetic browse refusal"));
  const { host, outside, retry, begin, render, close, dispose } = mountRunsRetry(client, selected, browse);
  try {
    await render();
    const heading = host.querySelector('[aria-label="Analytics runs"] h2');
    assert.ok(heading);
    assert.equal(population.mock.calls.length, 1);
    assert.equal(read.mock.calls.length, 1);
    for (const focus of ["restore", "move", "close"]) {
      const reportRead = Promise.withResolvers<ActivityPopulationSelection>();
      const browseRead = Promise.withResolvers<Awaited<ReturnType<ActivityClient["readActivityPopulation"]>>>();
      if (!hidden) population.mockReturnValueOnce(reportRead.promise);
      read.mockReturnValueOnce(browseRead.promise);
      const populationCount: number = population.mock.calls.length;
      const browseCount: number = read.mock.calls.length;
      const action = await begin();
      assert.equal(document.activeElement === heading, true);
      assert.equal(retry() === undefined, true);
      assert.equal(action.isConnected, false);
      assert.ok(host.querySelector('[aria-label="Loading Analytics runs"][aria-busy="true"]'));
      await act(async () => action.click());
      assert.equal(population.mock.calls.length, populationCount + (hidden ? 0 : 1));
      assert.equal(read.mock.calls.length, browseCount + (hidden ? 1 : 0));
      if (focus !== "restore") outside.focus();
      if (!hidden) {
        await act(async () => reportRead.resolve(selected));
        assert.equal(read.mock.calls.length, browseCount + 1);
        assert.deepEqual(read.mock.calls[browseCount]?.slice(0, 2), [selected, browse]);
        assert.equal(retry() === undefined, true);
        assert.ok(host.querySelector('[aria-label="Loading Analytics runs"][aria-busy="true"]'));
      }
      if (focus === "close") await close();
      await act(async () => {
        if (hidden) browseRead.resolve({ selection: selected, browse: browseResult(selected, browse) });
        else browseRead.reject(new Error("synthetic browse retry refusal"));
      });
      if (focus !== "close") assert.ok(retry());
      assert.equal(document.activeElement === (focus === "restore" ? retry() : outside), true);
      if (!hidden && focus === "restore") {
        const restored = retry();
        assert.ok(restored);
        const lateBrowse = Promise.withResolvers<Awaited<ReturnType<ActivityClient["readActivityPopulation"]>>>();
        const failedPopulation = Promise.withResolvers<ActivityPopulationSelection>();
        read.mockReturnValueOnce(lateBrowse.promise);
        await act(async () => changeRunData(client, selected.report.from));
        assert.equal(population.mock.calls.length, populationCount + 2);
        assert.equal(read.mock.calls.length, browseCount + 2);
        population.mockReturnValueOnce(failedPopulation.promise);
        await act(async () => changeRunData(client, selected.report.from));
        assert.equal(population.mock.calls.length, populationCount + 3);
        await act(async () => failedPopulation.reject(new Error("synthetic population refresh refusal")));
        assert.equal(read.mock.calls.length, browseCount + 2);
        assert.equal(retry() === restored, true);
        await act(async () => lateBrowse.resolve({ selection: selected, browse: browseResult(selected, browse) }));
        assert.equal(read.mock.calls.length, browseCount + 2);
        assert.equal(retry() === restored, true);
        assert.equal(document.activeElement === restored, true);
      }
    }
  } finally { await dispose(); }
});
it("keeps a selected Runs refusal after a passive population failure until an authoritative retry succeeds", async () => {
  const selected = selection([{ status: "done" }]);
  const intermediate = { ...selected, snapshot: { ...selected.snapshot, token: "ap1.intermediate.signature" } };
  const next = selection([{ status: "done", title: "Refreshed person" }]);
  const refreshed = { ...next, snapshot: { ...next.snapshot, token: "ap1.refreshed.signature" } };
  const browse = { metric: "completed", page: 0 } as const;
  const client = clientOf(selected);
  const populationRead = vi.mocked(client.activityPopulation);
  const browseRead = vi.mocked(client.readActivityPopulation);
  const exportRead = vi.mocked(client.exportActivityPopulationCsv);
  const refresh = Promise.withResolvers<ActivityPopulationSelection>();
  const retryPopulation = Promise.withResolvers<ActivityPopulationSelection>();
  const overlappingRefresh = Promise.withResolvers<ActivityPopulationSelection>();
  const oldBrowse = Promise.withResolvers<Awaited<ReturnType<ActivityClient["readActivityPopulation"]>>>();
  const freshBrowse = Promise.withResolvers<Awaited<ReturnType<ActivityClient["readActivityPopulation"]>>>();
  const code = "ACTIVITY_SNAPSHOT_STALE_OR_SELECTION_MISMATCH";
  const refusal = { state: "unavailable", reason: ERROR_CATALOG[code].text };
  browseRead.mockRejectedValueOnce(new DashboardClientError({ kind: "http", code, status: 409, message: "synthetic browse refusal" }));
  const root = createRoot(document.createElement("div"));
  let state: ReturnType<typeof useActivityWiring>;
  const current = (): ReturnType<typeof useActivityWiring> => state;
  function Probe({ attempt, query }: { attempt: number; query?: string }) {
    const filter = query === undefined ? browse : { ...browse, query };
    state = useActivityWiring(client, selected.report, filter, { sources, enabled: true, attempt });
    return null;
  }
  try {
    await act(async () => root.render(createElement(Probe, { attempt: 0 })));
    assert.deepEqual(state!.browse, refusal);
    assert.equal(browseRead.mock.calls.length, 1);
    assert.equal(populationRead.mock.calls.length, 2);
    populationRead.mockReturnValueOnce(refresh.promise);
    await act(async () => changeRunData(client, selected.report.from));
    assert.equal(populationRead.mock.calls.length, 3);
    assert.equal(state!.pending, true);
    assert.deepEqual(state!.browse, refusal);
    await act(async () => refresh.reject(new Error("synthetic population refusal")));
    assert.equal(state!.pending, false);
    assert.equal(state!.reading, false);
    assert.deepEqual(state!.data, { state: "loaded", report: projectActivityPopulation(selected) });
    assert.deepEqual(state!.browse, refusal);
    assert.equal(state!.notice, ERROR_CATALOG.DASHBOARD_READ_FAILED.text);
    assert.equal(browseRead.mock.calls.length, 1);
    assert.equal(state!.exportReady, false);
    await assert.rejects(state!.exportCsv(), { code });
    assert.equal(exportRead.mock.calls.length, 0);
    await act(async () => root.render(createElement(Probe, { attempt: 0, query: "other" })));
    assert.equal(state!.browse, undefined);
    assert.equal(browseRead.mock.calls.length, 1);
    await act(async () => root.render(createElement(Probe, { attempt: 0 })));
    assert.deepEqual(state!.browse, refusal);
    populationRead.mockReturnValueOnce(retryPopulation.promise);
    await act(async () => root.render(createElement(Probe, { attempt: 1 })));
    assert.equal(populationRead.mock.calls.length, 4);
    assert.equal(browseRead.mock.calls.length, 1);
    assert.equal(state!.pending, true);
    await act(async () => retryPopulation.reject(new Error("synthetic population retry refusal")));
    assert.deepEqual(state!.browse, refusal);
    assert.equal(state!.pending, false);
    assert.equal(state!.reading, false);
    assert.equal(browseRead.mock.calls.length, 1);
    assert.equal(state!.exportReady, false);
    await assert.rejects(state!.exportCsv(), { code });
    assert.equal(exportRead.mock.calls.length, 0);

    populationRead.mockResolvedValueOnce(intermediate);
    browseRead.mockReturnValueOnce(oldBrowse.promise).mockReturnValueOnce(freshBrowse.promise);
    await act(async () => changeRunData(client, selected.report.from));
    assert.equal(populationRead.mock.calls.length, 5);
    assert.deepEqual(browseRead.mock.calls[1]?.slice(0, 2), [intermediate, browse]);
    assert.equal(state!.pending, true);
    assert.deepEqual(state!.browse, refusal);
    populationRead.mockReturnValueOnce(overlappingRefresh.promise);
    await act(async () => changeRunData(client, selected.report.from));
    assert.deepEqual(state!.browse, refusal);
    await act(async () => overlappingRefresh.reject(new Error("synthetic overlapping refusal")));
    assert.deepEqual(state!.browse, refusal);
    assert.equal(state!.pending, false);
    assert.equal(browseRead.mock.calls.length, 2);
    populationRead.mockResolvedValueOnce(refreshed);
    await act(async () => root.render(createElement(Probe, { attempt: 2 })));
    assert.equal(browseRead.mock.calls.length, 3);
    assert.deepEqual(browseRead.mock.calls[2]?.slice(0, 2), [refreshed, browse]);
    await act(async () => oldBrowse.resolve({ selection: intermediate, browse: browseResult(intermediate, browse) }));
    assert.equal(state!.pending, true);
    assert.deepEqual(state!.browse, refusal);
    assert.equal(state!.exportReady, false);
    await act(async () => freshBrowse.resolve({ selection: refreshed, browse: browseResult(refreshed, browse) }));
    assert.equal(state!.pending, false);
    const result = current().browse;
    assert.ok(result?.state === "loaded");
    assert.equal(result.rows[0]?.subject, "Refreshed person");
    assert.equal(state!.exportReady, true);
    await state!.exportCsv();
    assert.deepEqual(exportRead.mock.calls.map(([input]) => input), [refreshed]);
  } finally { await act(async () => root.unmount()); }
});
