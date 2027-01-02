// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { useActivityWiring } from "../../../src/dashboard/state/activity-wiring-adapter.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { useDashboardDay } from "../../../src/dashboard/state/use-dashboard-day.js";
import type { ActivityPopulationSelection } from "../../../src/models/dashboard/activity.js";
import { LocalDateSchema } from "../../../src/rules/identity/ids.js";
import { FIXTURE_DAY_WIRE } from "../../support/fixtures/dashboard/fixture-day.js";
import { clientOf, selection, sources } from "../../support/helpers/dashboard/activity-wiring-fixtures.js";

beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
afterEach(() => vi.unstubAllGlobals());

const REPORT_DAY = "2026-08-03";
const AUGUST = "2026-08-20";
const SEPTEMBER = "2026-09-10";
const THREE_RUNS = selection();
const TWO_RUNS = selection([{ status: "done", durationMs: 0 }, { status: "queued" }]);
const NO_RUNS = selection([]);
const USAGE_DAY = "2026-08-10";
const USAGE_PERIOD = { from: "2026-08-08", to: "2026-08-14" };
type UsageRead = DashboardClient["activityReport"];
const usageReport = (runs: number): Awaited<ReturnType<UsageRead>> => ({ ...THREE_RUNS.report, ...USAGE_PERIOD,
  days: THREE_RUNS.report.days.map(row => ({ ...row, day: USAGE_DAY, runs })) });

function mountBesideQueue({ report = THREE_RUNS, analytics = true, usage }: { report?: ActivityPopulationSelection; analytics?: boolean; usage?: UsageRead } = {}) {
  const population = vi.fn<DashboardClient["activityPopulation"]>(async () => report);
  const periods = usage && { workflows: { from: report.report.from, to: report.report.to, attempt: 0 }, assistant: { ...USAGE_PERIOD, attempt: 0 } };
  let subscription: Parameters<DashboardClient["subscribeDay"]>[0] | undefined;
  const client: DashboardClient = { ...createDashboardClient({ baseUrl: "http://fixture.test" }), ...clientOf(report), activityPopulation: population,
    ...(usage && { activityReport: usage }), subscribeDay: input => {
      subscription = input;
      return { select() {}, close() {} };
    } };
  let total: number | undefined;
  function Probe({ day, enabled }: { day: string; enabled: boolean }) {
    useDashboardDay(day);
    const { data } = useActivityWiring(client, report.report, null, { sources, enabled, periods: enabled ? periods : undefined });
    total = data.state === "loaded" ? data.report.total : undefined;
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const view = { day: AUGUST, enabled: analytics };
  const show = (next: Partial<typeof view>) => act(async () => root.render(createElement(DashboardClientProvider, { client,
    children: createElement(Probe, Object.assign(view, next)) })));
  const serve = async (day: string, counts: Readonly<Record<string, number>>, pending?: () => void) => {
    await show({ day });
    const active = subscription;
    assert.ok(active?.day === day);
    const frame = { ...FIXTURE_DAY_WIRE, day: LocalDateSchema.parse(day), queueSurfaces: [], monthCounts: [] };
    await act(async () => active.onDay(frame, "pc:1", "pending"));
    pending?.();
    const monthCounts = Object.entries(counts).map(([counted, count]) => ({ day: LocalDateSchema.parse(counted), count }));
    await act(async () => active.onDay({ ...frame, monthCounts }, "pc:2", "ready"));
  };
  return { population, serve, selectDay: (day: string) => show({ day }), openAnalytics: () => show({ enabled: true }), closeAnalytics: () => show({ enabled: false }),
    shows: (reads: number, runs: number) => assert.deepEqual({ reads: population.mock.calls.length, runs: total }, { reads, runs }),
    unmount: () => act(async () => root.unmount()) };
}

it("keeps unchanged August Analytics while the Queue visits September and returns", async () => {
  const page = mountBesideQueue();
  try {
    await page.serve(AUGUST, { [REPORT_DAY]: 3, [AUGUST]: 1 });
    page.shows(1, 3);
    await page.serve(SEPTEMBER, { [SEPTEMBER]: 2 });
    page.shows(1, 3);
    await page.serve(AUGUST, { [REPORT_DAY]: 3, [AUGUST]: 1 });
    page.shows(1, 3);
  } finally { await page.unmount(); }
});

it.each<{ change: string; august: Record<string, number>; report: ActivityPopulationSelection; runs: number }>([
  { change: "one day loses a run", august: { [REPORT_DAY]: 2, [AUGUST]: 1 }, report: TWO_RUNS, runs: 2 },
  { change: "one day loses every run", august: { [AUGUST]: 1 }, report: NO_RUNS, runs: 0 },
  { change: "the month is empty", august: {}, report: NO_RUNS, runs: 0 },
])("reads August Analytics once more when $change during a September visit", async ({ august, report, runs }) => {
  const page = mountBesideQueue();
  try {
    await page.serve(AUGUST, { [REPORT_DAY]: 3, [AUGUST]: 1 });
    await page.serve(SEPTEMBER, {});
    page.shows(1, 3);
    page.population.mockResolvedValue(report);
    await page.serve(AUGUST, august);
    page.shows(2, runs);
  } finally { await page.unmount(); }
});

it("refreshes August Analytics read during a September visit although the old August count matches on return", async () => {
  const page = mountBesideQueue({ report: TWO_RUNS, analytics: false });
  try {
    await page.serve(AUGUST, { [REPORT_DAY]: 3 });
    await page.serve(SEPTEMBER, {});
    await page.openAnalytics();
    page.shows(1, 2);
    page.population.mockResolvedValue(THREE_RUNS);
    await page.serve(AUGUST, { [REPORT_DAY]: 3 });
    page.shows(2, 3);
    await page.serve(AUGUST, { [REPORT_DAY]: 3 });
    page.shows(2, 3);
  } finally { await page.unmount(); }
});

it("refreshes August Analytics that shows runs added and removed during a September visit", async () => {
  const page = mountBesideQueue({ report: TWO_RUNS, analytics: false });
  try {
    await page.serve(AUGUST, { [AUGUST]: 1 });
    await page.serve(SEPTEMBER, {});
    await page.openAnalytics();
    page.shows(1, 2);
    page.population.mockResolvedValue(NO_RUNS);
    await page.serve(AUGUST, { [AUGUST]: 1 });
    page.shows(2, 0);
  } finally { await page.unmount(); }
});

it("refreshes August Analytics whose read was still open when the Queue left August", async () => {
  const page = mountBesideQueue({ analytics: false });
  const held = Promise.withResolvers<ActivityPopulationSelection>();
  try {
    await page.serve(AUGUST, { [REPORT_DAY]: 3 });
    page.population.mockReturnValueOnce(held.promise);
    await page.openAnalytics();
    await page.serve(SEPTEMBER, {});
    await act(async () => held.resolve(TWO_RUNS));
    page.shows(1, 2);
    await page.serve(AUGUST, { [REPORT_DAY]: 3 });
    page.shows(2, 3);
  } finally { await page.unmount(); }
});

it("refreshes August Analytics read before the first September frame arrives", async () => {
  const page = mountBesideQueue({ report: TWO_RUNS, analytics: false });
  try {
    await page.serve(AUGUST, { [REPORT_DAY]: 3 });
    await page.selectDay(SEPTEMBER);
    await page.openAnalytics();
    await page.serve(SEPTEMBER, {});
    page.shows(1, 2);
    page.population.mockResolvedValue(THREE_RUNS);
    await page.serve(AUGUST, { [REPORT_DAY]: 3 });
    page.shows(2, 3);
  } finally { await page.unmount(); }
});

it("checks the first ready month against Analytics loaded while counts were pending", async () => {
  const page = mountBesideQueue({ report: TWO_RUNS });
  try {
    await page.serve(AUGUST, {}, () => {
      page.shows(1, 2);
      page.population.mockResolvedValue(NO_RUNS);
    });
    page.shows(2, 0);
    await page.serve(AUGUST, {});
    page.shows(2, 0);
  } finally { await page.unmount(); }
});

it("lets Analytics still open at the first ready month finish, then reads it again only because its total differs", async () => {
  const page = mountBesideQueue();
  const held = Promise.withResolvers<ActivityPopulationSelection>();
  page.population.mockReturnValueOnce(held.promise);
  try {
    await page.serve(AUGUST, { [REPORT_DAY]: 3 });
    assert.equal(page.population.mock.calls.length, 1);
    await act(async () => held.resolve(TWO_RUNS));
    page.shows(2, 3);
    await page.serve(AUGUST, { [REPORT_DAY]: 3 });
    page.shows(2, 3);
  } finally { await page.unmount(); }
});

it("reads a settled Assistant period again when later counts differ from its daily totals", async () => {
  const usage = vi.fn<UsageRead>(async () => usageReport(1));
  const page = mountBesideQueue({ usage });
  const counts = { [REPORT_DAY]: 3, [USAGE_DAY]: 2 };
  try {
    await page.serve(AUGUST, counts, () => {
      page.shows(1, 3);
      assert.equal(usage.mock.calls.length, 1);
      usage.mockResolvedValue(usageReport(2));
    });
    page.shows(1, 3);
    assert.equal(usage.mock.calls.length, 2);
    await page.serve(AUGUST, counts);
    page.shows(1, 3);
    assert.equal(usage.mock.calls.length, 2);
  } finally { await page.unmount(); }
});

it("ignores the late totals of reads cancelled by closing Analytics once their replacements have loaded", async () => {
  const usage = vi.fn<UsageRead>(async () => usageReport(2));
  const page = mountBesideQueue({ usage });
  const cancelledRuns = Promise.withResolvers<ActivityPopulationSelection>();
  const cancelledUsage = Promise.withResolvers<Awaited<ReturnType<UsageRead>>>();
  page.population.mockReturnValueOnce(cancelledRuns.promise);
  usage.mockReturnValueOnce(cancelledUsage.promise);
  try {
    await page.serve(AUGUST, { [REPORT_DAY]: 3, [USAGE_DAY]: 2 });
    assert.deepEqual([page.population.mock.calls.length, usage.mock.calls.length], [1, 1]);
    await page.closeAnalytics();
    await page.openAnalytics();
    page.shows(2, 3);
    assert.equal(usage.mock.calls.length, 2);
    await act(async () => {
      cancelledRuns.resolve(TWO_RUNS);
      cancelledUsage.resolve(usageReport(1));
    });
    page.shows(2, 3);
    assert.equal(usage.mock.calls.length, 2);
  } finally { await page.unmount(); }
});

it("refreshes a nonempty report when the first visit to its month finds no runs", async () => {
  const page = mountBesideQueue({ report: TWO_RUNS });
  try {
    await page.serve(SEPTEMBER, { [SEPTEMBER]: 2 });
    page.shows(1, 2);
    page.population.mockResolvedValue(NO_RUNS);
    await page.serve(AUGUST, {});
    page.shows(2, 0);
    await page.serve(AUGUST, {});
    page.shows(2, 0);
  } finally { await page.unmount(); }
});

it.each<{ month: string; august: Record<string, number>; before: ActivityPopulationSelection; after: [reads: number, runs: number] }>([
  { month: "an empty August without another read", august: {}, before: NO_RUNS, after: [1, 0] },
  { month: "an August with runs with one more read", august: { [REPORT_DAY]: 3 }, before: TWO_RUNS, after: [2, 3] },
])("first visits $month", async ({ august, before, after }) => {
  const page = mountBesideQueue({ report: before });
  try {
    await page.serve(SEPTEMBER, { [SEPTEMBER]: 2 });
    page.shows(1, before.population.length);
    page.population.mockResolvedValue(THREE_RUNS);
    await page.serve(AUGUST, august);
    page.shows(...after);
  } finally { await page.unmount(); }
});
