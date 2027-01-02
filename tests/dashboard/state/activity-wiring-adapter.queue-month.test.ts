// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { useActivityWiring } from "../../../src/dashboard/state/activity-wiring-adapter.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { useDashboardDay } from "../../../src/dashboard/state/use-dashboard-day.js";
import { LocalDateSchema } from "../../../src/rules/identity/ids.js";
import { FIXTURE_DAY_WIRE } from "../../support/fixtures/dashboard/fixture-day.js";
import { clientOf, selection, sources } from "../../support/helpers/dashboard/activity-wiring-fixtures.js";

beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
afterEach(() => vi.unstubAllGlobals());

const AUGUST = "2026-08-20";
const SEPTEMBER = "2026-09-10";

async function mountBesideQueue() {
  const selected = selection();
  const reportDay = selected.population[0].day;
  const activityPopulation = vi.fn<DashboardClient["activityPopulation"]>(async () => selected);
  let subscription: Parameters<DashboardClient["subscribeDay"]>[0] | undefined;
  const client: DashboardClient = { ...createDashboardClient({ baseUrl: "http://fixture.test" }), ...clientOf(selected), activityPopulation,
    subscribeDay: input => {
      subscription = input;
      return { select() {}, close() {} };
    } };
  let total: number | undefined;
  function Probe({ day }: { day: string }) {
    useDashboardDay(day);
    const { data } = useActivityWiring(client, selected.report, null, { sources, enabled: true });
    total = data.state === "loaded" ? data.report.total : undefined;
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const serve = async (day: string, counts: Readonly<Record<string, number>>) => {
    await act(async () => root.render(createElement(DashboardClientProvider, { client, children: createElement(Probe, { day }) })));
    const active = subscription;
    assert.ok(active?.day === day);
    const frame = { ...FIXTURE_DAY_WIRE, day: LocalDateSchema.parse(day), queueSurfaces: [], monthCounts: [] };
    await act(async () => active.onDay(frame, "pc:1", "pending"));
    const monthCounts = Object.entries(counts).map(([counted, count]) => ({ day: LocalDateSchema.parse(counted), count }));
    await act(async () => active.onDay({ ...frame, monthCounts }, "pc:2", "ready"));
  };
  return { reportDay, serve, reads: () => activityPopulation.mock.calls.length, total: () => total,
    unmount: () => act(async () => root.unmount()) };
}

it("keeps unchanged August Analytics while the Queue visits September and returns", async () => {
  const page = await mountBesideQueue();
  try {
    await page.serve(AUGUST, { [page.reportDay]: 3, [AUGUST]: 1 });
    assert.equal(page.reads(), 1);
    await page.serve(SEPTEMBER, { [SEPTEMBER]: 2 });
    assert.equal(page.reads(), 1);
    await page.serve(AUGUST, { [page.reportDay]: 3, [AUGUST]: 1 });
    assert.equal(page.reads(), 1);
    assert.equal(page.total(), 3);
  } finally { await page.unmount(); }
});

it.each<{ change: string; august: (reportDay: string) => Record<string, number> }>([
  { change: "one day loses a run", august: reportDay => ({ [reportDay]: 2, [AUGUST]: 1 }) },
  { change: "one day loses every run", august: () => ({ [AUGUST]: 1 }) },
  { change: "the month is empty", august: () => ({}) },
])("reads August Analytics once more when $change during a September visit", async ({ august }) => {
  const page = await mountBesideQueue();
  try {
    await page.serve(AUGUST, { [page.reportDay]: 3, [AUGUST]: 1 });
    await page.serve(SEPTEMBER, {});
    assert.equal(page.reads(), 1);
    await page.serve(AUGUST, august(page.reportDay));
    assert.equal(page.reads(), 2);
  } finally { await page.unmount(); }
});
