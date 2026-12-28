import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vitest";
import { ActivityPopulationSelectionSchema, ActivityPopulationBrowseResultSchema, type ActivityPopulationRun, type ActivityPopulationSelection, type ActivityPopulationBrowse, type ActivityPopulationBrowseResult } from "../../../../src/models/dashboard/activity.js";
import { buildActivityVolumeBoundarySkeleton } from "../../../../src/rules/activity/activity-volume.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { RunIdSchema } from "../../../../src/rules/identity/ids.js";
import { type ActivityClient } from "../../../../src/dashboard/state/activity-wiring-adapter.js";
import { noteRunData } from "../../../../src/dashboard/state/run-data-changes.js";
import { type DashboardDayWire } from "../../../../src/models/dashboard/projection.js";
import { ViewNavigationContext, type ViewNavigation } from "../../../../src/dashboard/app/navigation/view-route-model.js";
import { ActivityReport } from "../../../../src/dashboard/surfaces/activity/activity.js";
import { createActivityReportFixtures } from "./activity-report-fixtures.js";

export const sources = Object.freeze({ fixture: "hidden" as const });
export function selection(rowsInput: readonly Partial<ActivityPopulationRun>[] = [{ status: "done", durationMs: 0 }, { status: "failed", durationMs: 42000 }, { status: "queued" }], from?: string): ActivityPopulationSelection {
  const fixture = createActivityReportFixtures().EMPTY;
  const empty = from === undefined ? fixture : { ...fixture, from,
    assistantMessages: { ...fixture.assistantMessages, days: fixture.assistantMessages.days.filter(row => row.day >= from) },
    assistantActions: { ...fixture.assistantActions, days: fixture.assistantActions.days.filter(row => row.day >= from) } };
  const day = empty.from > "2026-08-03" ? empty.from : "2026-08-03";
  const population = rowsInput.map((row, index) => ({
    runId: RunIdSchema.parse(`00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`),
    workflowId: "fixture", title: `Person ${index + 1}`, attempt: 1, parentRunId: null, shape: "single" as const, day, status: "queued" as const,
    terminal: ["done", "failed", "cancelled", "partial"].includes(row.status ?? "queued"),
    durationMs: null, readback: null, receiptResult: null, warningCount: null, ...row
  }));
  const count = (status: string) => population.filter(row => row.status === status).length;
  const terminal = population.filter(row => row.terminal);
  const measured = terminal.flatMap(row => row.durationMs === null ? [] : [row.durationMs]).sort((a, b) => a - b);
  const medianMs = measured.length ? { state: "present" as const, value: measured[Math.floor(measured.length / 2)] } : { state: "absent" as const, reason: "No measurement" };
  const typicalMedian = { measuredRuns: measured.length, medianMs };
  const outcomes = { done: count("done"), failed: count("failed"), attention: count("partial") + count("awaiting-approval") + count("blocked") };
  const failedAt = count("failed") === 0 ? [] : [{ state: "unavailable" as const, reason: "the failed run has no task span that records the step where it failed", runs: count("failed") }];
  const dayTotal = population.length === 0 ? [] : [{ day, runs: population.length, outcomes, typicalTime: typicalMedian }];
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
    volume: { state: "complete", ...skeleton, coveredRuns: population.length, buckets: skeleton.buckets.map(bucket => ({ ...bucket, runs: bucket.start.slice(0, 10) === day ? population.length : 0 })) } };
  const identity = { from: report.from, to: report.to, generatedAt: report.generatedAt, expiresAt: "2026-08-07T12:15:00.000Z", sourceIdentity: "a".repeat(64), authorityGeneration: 1, reportDigest: sha256Hex(canonicalJsonStringify(report)) };
  const successfulTiming = population.length ? [{ workflowId: "fixture", totalMs: timed.length ? timed.reduce((sum, n) => sum + n, 0) : null, measured: timed.length, unmeasured: timing.length - timed.length }] : [];
  return ActivityPopulationSelectionSchema.parse({ report: { ...report, snapshot: { ...identity, token: "as1.fixture.signature" } }, population, successfulTiming, snapshot: { ...identity, reportToken: "as1.fixture.signature", populationDigest: sha256Hex(canonicalJsonStringify({ population, successfulTiming })), token: "ap1.fixture.signature" } });
}
const monthCounts = new WeakMap<object, Map<string, number>>();
export function changeRunData(client: object, day: string): void {
  const counts = monthCounts.get(client) ?? new Map<string, number>(); monthCounts.set(client, counts);
  counts.set(day, (counts.get(day) ?? 0) + 1);
  noteRunData(client, { day, queueSurfaces: [], monthCounts: [...counts].map(([day, count]) => ({ day, count })) } as unknown as DashboardDayWire, undefined, "ready");
}
export function browseResult(selected: ActivityPopulationSelection, browse: ActivityPopulationBrowse): ActivityPopulationBrowseResult {
  const all = selected.population.filter(row => browse.metric === "completed" ? row.status === "done" : browse.metric === "timed" ? row.status === "done" && row.parentRunId === null && row.durationMs !== null : browse.metric === "failed" ? row.status === "failed" : ["queued", "running", "cancelling", "blocked", "awaiting-approval"].includes(row.status));
  const matches = all.filter(row => (browse.workflow === undefined || row.workflowId === browse.workflow)
    && (!browse.query || row.title.includes(browse.query)));
  const identity = { from: selected.report.from, to: selected.report.to, token: selected.snapshot.token, browse };
  return ActivityPopulationBrowseResultSchema.parse({ identity: { ...identity, digest: sha256Hex(canonicalJsonStringify(identity)) }, total: all.length, totalMatches: matches.length, start: browse.page * 20, rows: matches.slice(browse.page * 20, browse.page * 20 + 20), run: browse.run ? matches.find(row => row.runId === browse.run) ?? null : null });
}
export function clientOf(selected: ActivityPopulationSelection): ActivityClient {
  const unavailable = async (): Promise<never> => { throw new Error("unrequested detail"); };
  return {
    activityReport: vi.fn(async () => selected.report),
    activityPopulation: vi.fn(async () => selected),
    readActivityPopulation: vi.fn<ActivityClient["readActivityPopulation"]>(async (_selection, browse) => ({
      selection: selected, browse: browse === undefined ? null : browseResult(selected, browse),
    })),
    exportActivityPopulationCsv: vi.fn(async () => ({ filename: "selected.csv", mediaType: "text/csv; charset=utf-8", bytes: new ArrayBuffer(2) })),
    dashboardDay: vi.fn(unavailable), runDetail: vi.fn(unavailable), runSection: vi.fn(unavailable), artifactUrl: () => "unavailable",
  };
}

export function mountRunsRetry(client: ActivityClient, selected: ActivityPopulationSelection, browse: ActivityPopulationBrowse) {
  const navigation: ViewNavigation = { view: { activityBrowse: browse }, start: false, setStart() {}, update() {} };
  const host = document.body.appendChild(document.createElement("div"));
  const outside = document.body.appendChild(document.createElement("button"));
  const root = createRoot(host);
  const retry = () => [...host.querySelectorAll("button")].find(button => button.textContent === "Retry");
  const begin = async () => {
    const action = retry();
    assert.ok(action);
    await act(async () => {
      action.focus();
      action.click();
    });
    return action;
  };
  const render = () => act(async () => root.render(createElement(ViewNavigationContext.Provider, { value: navigation }, createElement(ActivityReport, {
    client, range: `${selected.report.from}..${selected.report.to}`, today: selected.report.to, onRange() {}, workflowSources: sources,
  }))));
  const close = () => act(async () => root.render(null));
  const dispose = async () => {
    await act(async () => root.unmount());
    host.remove();
    outside.remove();
  };
  return { host, outside, retry, begin, render, close, dispose };
}
