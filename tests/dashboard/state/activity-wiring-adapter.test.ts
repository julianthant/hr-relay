// @vitest-environment jsdom
import { DS_STATUS } from "../../../src/dashboard/ds/ui.js";
import assert from "node:assert/strict";
import { act, createElement, StrictMode, useState, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { ActivityPopulationSelectionSchema, ActivityPopulationBrowseResultSchema, type ActivityPopulationRun, type ActivityPopulationSelection, type ActivityPopulationBrowse, type ActivityPopulationBrowseResult } from "../../../src/models/dashboard/activity.js";
import { buildActivityVolumeBoundarySkeleton } from "../../../src/rules/activity/activity-volume.js";
import { canonicalJsonStringify } from "../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../src/rules/validation/sha256.js";
import { LocalDateSchema, RunIdSchema } from "../../../src/rules/identity/ids.js";
import { useActivityWiring, type ActivityClient } from "../../../src/dashboard/state/activity-wiring-adapter.js";
import { projectActivityPopulation } from "../../../src/dashboard/state/activity-population.js";
import { projectActivityBrowse } from "../../../src/dashboard/state/activity-browse.js";
import { ActivityView } from "../../../src/dashboard/surfaces/activity/activity-view.js";
import { ERROR_CATALOG } from "../../../src/models/failures/error-catalog.js";
import { DashboardClientError } from "../../../src/dashboard/client/errors.js";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { keptActivityRanges, noteRunData, type RunDataRevision } from "../../../src/dashboard/state/run-data-changes.js";
import { KEPT_DAYS_LIMIT, keptDayFrame, useDashboardDay } from "../../../src/dashboard/state/use-dashboard-day.js";
import { QueueSurfaceWireSchema, UNAVAILABLE_WORKFLOW_LABEL, type DashboardDayWire } from "../../../src/models/dashboard/projection.js";
import { RunDetailSectionResponseSchema, RunDetailWireSchema } from "../../../src/models/dashboard/run-detail.js";
import { FIXTURE_DAY_WIRE, FIXTURE_IDS, FIXTURE_RUN_DETAILS } from "../../support/fixtures/dashboard/fixture-day.js";
import { createActivityReportFixtures } from "../../support/helpers/dashboard/activity-report-fixtures.js";

beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }); });
afterEach(() => vi.unstubAllGlobals());
const sources = Object.freeze({ fixture: "hidden" as const });
function selection(rowsInput: readonly Partial<ActivityPopulationRun>[] = [{ status: "done", durationMs: 0 }, { status: "failed", durationMs: 42000 }, { status: "queued" }], from?: string): ActivityPopulationSelection {
  const fixture = createActivityReportFixtures().EMPTY;
  const empty = from === undefined ? fixture : { ...fixture, from,
    assistantMessages: { ...fixture.assistantMessages, days: fixture.assistantMessages.days.filter(row => row.day >= from) },
    assistantActions: { ...fixture.assistantActions, days: fixture.assistantActions.days.filter(row => row.day >= from) } };
  const population = rowsInput.map((row, index) => ({ runId: RunIdSchema.parse(`00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`), workflowId: "fixture", title: `Person ${index + 1}`, attempt: 1, parentRunId: null, shape: "single" as const, day: "2026-08-03", status: "queued" as const, terminal: ["done", "failed", "cancelled", "partial"].includes(row.status ?? "queued"), durationMs: null, readback: null, receiptResult: null, warningCount: null, ...row }));
  const count = (status: string) => population.filter(row => row.status === status).length;
  const terminal = population.filter(row => row.terminal);
  const measured = terminal.flatMap(row => row.durationMs === null ? [] : [row.durationMs]).sort((a, b) => a - b);
  const medianMs = measured.length ? { state: "present" as const, value: measured[Math.floor(measured.length / 2)] } : { state: "absent" as const, reason: "No measurement" };
  const typicalMedian = { measuredRuns: measured.length, medianMs };
  const outcomes = { done: count("done"), failed: count("failed"), attention: count("partial") + count("awaiting-approval") + count("blocked") };
  const failedAt = count("failed") === 0 ? [] : [{ state: "unavailable" as const, reason: "the failed run has no task span that records the step where it failed", runs: count("failed") }];
  const dayTotal = population.length === 0 ? [] : [{ day: "2026-08-03", runs: population.length, outcomes, typicalTime: typicalMedian }];
  const timing = population.filter(row => row.status === "done" && row.parentRunId === null);
  const timed = timing.flatMap(row => row.durationMs === null ? [] : [row.durationMs]);
  const skeleton = buildActivityVolumeBoundarySkeleton(empty, "UTC");
  const report = { ...empty, totalRuns: population.length, terminalRuns: terminal.length, inFlightRuns: population.length - terminal.length,
    completion: { readBack: 0, warnings: 0, warningsUnknown: count("done") }, outcomeSplit: outcomes, typicalMedian, days: dayTotal,
    workflows: population.length ? [{ workflowId: "fixture", registration: { state: "unregistered", reason: "Synthetic registration unavailable" }, runs: population.length, completion: { readBack: 0, warnings: 0, warningsUnknown: count("done") }, failed: count("failed"), needsAttention: count("failed"), typicalTime: { measure: "successful-root-run-mean", measuredRuns: timed.length, unmeasuredRuns: timing.length - timed.length, meanMs: timed.length ? { state: "present", value: timed.reduce((sum, n) => sum + n, 0) / timed.length } : { state: "absent", reason: "No successful root measurement" } }, typicalMedian, outcomes, days: dayTotal, failedAt, cancelled: count("cancelled"), partial: count("partial"), open: population.length - terminal.length }] : [],
    categories: population.length ? [{ category: { state: "unregistered", reason: "Synthetic registration unavailable" }, runs: population.length }] : [],
    statuses: [...new Set(population.map(row => row.status))].map(status => ({ status, runs: count(status), sample: ["done", "failed", "cancelled", "partial"].includes(status) ? [] : population.filter(row => row.status === status).slice(0, 5).map(row => row.runId) })),
    outcomes: [...new Set(terminal.map(row => row.status))].map(outcome => ({ outcome, runs: count(outcome) })),
    durations: { measuredRuns: measured.length, unmeasuredRuns: terminal.length - measured.length, medianMs, longestMs: measured.length ? { state: "present", value: measured.at(-1), runId: terminal.find(row => row.durationMs === measured.at(-1))!.runId } : { state: "absent", reason: "No measurement" }, totalMs: measured.reduce((sum, n) => sum + n, 0) },
    ledger: { systems: [{ system: "ucpath", entries: 3, prod: 2, test: 1 }] },
    volume: { state: "complete", ...skeleton, coveredRuns: population.length, buckets: skeleton.buckets.map(bucket => ({ ...bucket, runs: bucket.start.slice(0, 10) === "2026-08-03" ? population.length : 0 })) } };
  const identity = { from: report.from, to: report.to, generatedAt: report.generatedAt, expiresAt: "2026-08-07T12:15:00.000Z", sourceIdentity: "a".repeat(64), authorityGeneration: 1, reportDigest: sha256Hex(canonicalJsonStringify(report)) };
  const successfulTiming = population.length ? [{ workflowId: "fixture", totalMs: timed.length ? timed.reduce((sum, n) => sum + n, 0) : null, measured: timed.length, unmeasured: timing.length - timed.length }] : [];
  return ActivityPopulationSelectionSchema.parse({ report: { ...report, snapshot: { ...identity, token: "as1.fixture.signature" } }, population, successfulTiming, snapshot: { ...identity, reportToken: "as1.fixture.signature", populationDigest: sha256Hex(canonicalJsonStringify({ population, successfulTiming })), token: "ap1.fixture.signature" } });
}
const monthCounts = new WeakMap<object, Map<string, number>>();
function changeRunData(client: object, day: string): void {
  const counts = monthCounts.get(client) ?? new Map<string, number>(); monthCounts.set(client, counts);
  counts.set(day, (counts.get(day) ?? 0) + 1);
  noteRunData(client, { day, queueSurfaces: [], monthCounts: [...counts].map(([day, count]) => ({ day, count })) } as unknown as DashboardDayWire, undefined, "ready");
}
function browseResult(selected: ActivityPopulationSelection, browse: ActivityPopulationBrowse): ActivityPopulationBrowseResult {
  const all = selected.population.filter(row => browse.metric === "completed" ? row.status === "done" : browse.metric === "timed" ? row.status === "done" && row.parentRunId === null && row.durationMs !== null : browse.metric === "failed" ? row.status === "failed" : ["queued", "running", "cancelling", "blocked", "awaiting-approval"].includes(row.status));
  const matches = all.filter(row => (browse.workflow === undefined || row.workflowId === browse.workflow)
    && (!browse.query || row.title.includes(browse.query)));
  const identity = { from: selected.report.from, to: selected.report.to, token: selected.snapshot.token, browse };
  return ActivityPopulationBrowseResultSchema.parse({ identity: { ...identity, digest: sha256Hex(canonicalJsonStringify(identity)) }, total: all.length, totalMatches: matches.length, start: browse.page * 20, rows: matches.slice(browse.page * 20, browse.page * 20 + 20), run: browse.run ? matches.find(row => row.runId === browse.run) ?? null : null });
}
function clientOf(selected: ActivityPopulationSelection): ActivityClient {
  const unavailable = async (): Promise<never> => { throw new Error("unrequested detail"); };
  return { activityPopulation: vi.fn(async () => selected), readActivityPopulation: vi.fn<ActivityClient["readActivityPopulation"]>(async (_selection, browse) => ({ selection: selected, browse: browse === undefined ? null : browseResult(selected, browse) })), exportActivityPopulationCsv: vi.fn(async () => ({ filename: "selected.csv", mediaType: "text/csv; charset=utf-8", bytes: new ArrayBuffer(2) })), dashboardDay: vi.fn(unavailable), runDetail: vi.fn(unavailable), runSection: vi.fn(unavailable), artifactUrl: () => "unavailable" };
}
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
    await act(async () => root.render(createElement(ActivityView, { data: { state: "loaded", report: projected }, range: projected.range, today: selected.report.to, onRange: () => {} })));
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
    state = useActivityWiring(client, selected.report, browse, sources, true);
    return createElement(ActivityView, { data: state.data, browse: state.browse, pending: state.pending, notice: state.notice, selection: browse, onSelection: setBrowse, range: selected.report, today: selected.report.to, onRange: () => {} });
  }
  try {
    await act(async () => root.render(createElement(Scene)));
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Search runs"]'); assert.ok(input); await act(async () => input.focus());
    const change = async (value: string) => act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
    await change("Person 1");
    assert.equal(document.activeElement === input, true); assert.equal(host.querySelector('input[aria-label="Search runs"]') === input, true);
    assert.match(host.textContent ?? "", /Refreshing Analytics selection/); assert.equal(host.querySelectorAll('a[aria-label^="Open logs for"][aria-disabled="true"]').length, 2);
    await assert.rejects(state!.exportCsv(), (error: unknown) => error instanceof DashboardClientError && error.code === "ACTIVITY_SNAPSHOT_STALE_OR_SELECTION_MISMATCH");
    await change("Person 2");
    assert.equal(pending.length, 2);
    await act(async () => pending[1].resolve({ selection: selected, browse: browseResult(selected, pending[1].browse) }));
    assert.equal(document.activeElement === input, true); assert.equal(host.querySelectorAll('a[aria-label^="Open logs for"]').length, 1); assert.match(host.textContent ?? "", /Person 2/);
    await act(async () => pending[0].resolve({ selection: selected, browse: browseResult(selected, pending[0].browse) }));
    assert.equal(host.querySelectorAll('a[aria-label^="Open logs for"]').length, 1); assert.match(host.textContent ?? "", /Person 2/);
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
    state = useActivityWiring(client, { from: selected.report.from, to: selected.report.to }, null, sources, true);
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
  function Scene({ current }: { current: ActivityClient }) { state = useActivityWiring(current, selected.report, null, sources, true); return null; }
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
  function Scene({ range }: { range: { from: string; to: string } }) { state = useActivityWiring(client, range, null, sources, true); return null; }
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
  function Scene() { state = useActivityWiring(undefined, { from: "2026-08-01", to: "2026-08-07" }, null, sources, true); return null; }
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
    const run = host.querySelector<HTMLAnchorElement>('a[aria-label^="Open logs for"]'); assert.ok(run);
    await act(async () => run.click());
    assert.match(host.textContent ?? "", /Logs unavailable/);
    assert.equal(host.querySelector('section[aria-label="Selected run logs"]') === null, true);
    assert.equal(vi.mocked(client.runDetail).mock.calls.length, 0);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

import { ActivityReport } from "../../../src/dashboard/surfaces/activity/activity.js";

it("refuses a served detail without exact day membership before reading any logs", async () => {
  const selected = selection([{ status: "done", durationMs: 0 }]);
  const client = clientOf(selected);
  client.dashboardDay = vi.fn(async () => ({ ...FIXTURE_START_PICKER_DAY_WIRE, queueSurfaces: [] }));
  const run = selected.population[0];
  await assert.rejects(projectActivityBrowse(client, { selection: selected, result: browseResult(selected, { metric: "completed", page: 0, run: run.runId }), sources: { fixture: "served" } }, new AbortController().signal), /The Analytics selection is out of date\. Select the period again\./u);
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

import { FIXTURE_START_PICKER_DAY_WIRE } from "../../support/fixtures/dashboard/fixture-start.js";

it("renders an invalid browse as a named refusal and revokes export after unmount", async () => {
  const selected = selection([]); const client = clientOf(selected);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  let state: ReturnType<typeof useActivityWiring>;
  function Scene() { state = useActivityWiring(client, selected.report, { metric: "completed", page: -1 }, sources, true); return null; }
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
      await act(async () => root.render(createElement(ActivityView, { data: { state: "loaded", report }, range: report.range, today: selected.report.to, onRange: () => {}, selection: { metric: "outstanding", page: 0 }, onSelection: () => {}, browse: { state: "loaded", total: 1, totalMatches: 1, start: 0, rows: [run] } })));
      const statusTitles = [...host.querySelectorAll<HTMLElement>("[title]")].map(element => element.title);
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
  function Probe() { state = useActivityWiring(client, { from: selected.report.from, to: selected.report.to }, null, sources, true); return null; }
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
  function Scene({ range }: { range: { from: string; to: string } }) { state = useActivityWiring(client, range, null, sources, true); return null; }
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
  function ActivityProbe() { state = useActivityWiring(client, initial.report, null, sources, true); return null; }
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
    state = useActivityWiring(client, selected.report, { metric: "completed", page: 0 }, sources, true);
    return createElement(ActivityView, { data: state.data, browse: state.browse, pending: state.pending, notice: state.notice, selection: { metric: "completed", page: 0 }, onSelection: () => {}, range: selected.report, today: selected.report.to, onRange: () => {} });
  }
  try {
    await act(async () => root.render(createElement(Scene)));
    assert.equal(vi.mocked(client.readActivityPopulation).mock.calls.length, 1);
    assert.deepEqual(state!.data, { state: "loaded", report: projectActivityPopulation(selected) });
    assert.ok(host.querySelector('section[aria-label="Analytics runs"]'));
    assert.equal(host.querySelector('a[aria-label^="Open logs for"]') === null, true);
    assert.equal(state!.pending, true); assert.equal(state!.browse, undefined); assert.equal(state!.exportReady, false);
    await assert.rejects(state!.exportCsv());
    await act(async () => held.resolve({ selection: selected, browse: browseResult(selected, { metric: "completed", page: 0 }) }));
    assert.equal(state!.pending, false); assert.equal(state!.exportReady, true);
    await state!.exportCsv();
  } finally { act(() => root.unmount()); host.remove(); }
});

it("refuses an in-flight export after same-client authority replacement loads another snapshot", async () => {
  const a = selection([{ status: "done", durationMs: 1000 }]);
  const b = selection([{ status: "done", durationMs: 4300 }, { status: "failed" }]);
  const client = clientOf(a);
  const held = Promise.withResolvers<Awaited<ReturnType<ActivityClient["exportActivityPopulationCsv"]>>>();
  client.exportActivityPopulationCsv = vi.fn(() => held.promise);
  const root = createRoot(document.createElement("div"));
  let state: ReturnType<typeof useActivityWiring>;
  function Probe() { state = useActivityWiring(client, a.report, null, sources, true); return null; }
  const render = (nowIso: string) => createElement(DashboardClientProvider, { client: client as DashboardClient, children: createElement(FixtureCommandBinding, { actorId: "local-operator", nowIso, children: createElement(Probe) }) });
  try {
    await act(async () => root.render(render("2026-08-07T12:00:00.000Z")));
    assert.deepEqual(state!.data, { state: "loaded", report: projectActivityPopulation(a) });
    const exportingA = state!.exportCsv();
    const outcome = exportingA.then(() => undefined, (error: unknown) => error);
    vi.mocked(client.activityPopulation).mockResolvedValueOnce(b);
    await act(async () => root.render(render("2026-08-07T12:01:00.000Z")));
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

import { FixtureCommandBinding } from "../../support/helpers/dashboard/command-binding.js";

it("retains a coherent completed report and browse across population refresh, failure and revisit, then promotes together", async () => {
  const a = selection([{ status: "done", durationMs: 1000 }]);
  const b = selection([{ status: "done", durationMs: 4300, title: "Refreshed person" }, { status: "failed" }]);
  b.snapshot.token = "ap1.fixture.refreshed";
  const client = clientOf(a);
  const browse = { metric: "completed" as const, page: 0 };
  const held = Promise.withResolvers<Awaited<ReturnType<ActivityClient["readActivityPopulation"]>>>();
  client.activityPopulation = vi.fn().mockResolvedValueOnce(a).mockResolvedValue(b);
  let bCalls = 0;
  client.readActivityPopulation = vi.fn<ActivityClient["readActivityPopulation"]>(async input => input === a
    ? { selection: a, browse: browseResult(a, browse) }
    : ++bCalls === 1 ? held.promise : { selection: b, browse: browseResult(b, browse) });
  const host = document.createElement("div"); const root = createRoot(host);
  changeRunData(client, "2026-08-31");
  let state: ReturnType<typeof useActivityWiring>;
  function Probe() {
    state = useActivityWiring(client, a.report, browse, sources, true);
    return createElement(ActivityView, { data: state.data, browse: state.browse, pending: state.pending, blocked: !state.exportReady, notice: state.notice, selection: browse, onSelection: () => {}, range: a.report, today: a.report.to, onRange: () => {} });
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
    assert.equal(bCalls, 1);
    assert.deepEqual(state!.data, firstReport); assert.deepEqual(state!.browse, firstBrowse);
    assert.equal(host.querySelector("table")?.textContent, text);
    assert.equal(host.querySelector('[data-slot="skeleton"]') === null, true);
    assert.equal(state!.pending, true); assert.equal(state!.exportReady, false);
    await assert.rejects(state!.exportCsv());
    await act(async () => root.render(render(false)));
    await act(async () => root.render(render(true)));
    assert.equal(bCalls, 1);
    assert.deepEqual(state!.data, firstReport); assert.deepEqual(state!.browse, firstBrowse);
    assert.equal(host.querySelector("table")?.textContent, text);
    assert.equal(host.querySelector('[data-slot="skeleton"]') === null, true);
    await assert.rejects(state!.exportCsv());
    await act(async () => held.reject(new Error("synthetic new snapshot browse failed")));
    assert.deepEqual(state!.data, firstReport); assert.deepEqual(state!.browse, firstBrowse);
    assert.equal(state!.notice, ERROR_CATALOG.DASHBOARD_READ_FAILED.text);
    assert.equal(state!.pending, false); assert.equal(state!.exportReady, false);
    assert.ok(host.querySelector('a[aria-label^="Open logs for"][aria-disabled="true"]'));
    await act(async () => root.render(render(false)));
    await act(async () => root.render(render(true)));
    assert.deepEqual(state!.data, { state: "loaded", report: projectActivityPopulation(b) });
    assert.equal(state!.browse?.state, "loaded"); assert.match(host.textContent ?? "", /Refreshed person/);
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
