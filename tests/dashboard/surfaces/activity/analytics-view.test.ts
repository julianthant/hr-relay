// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, Profiler } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { ActivityView } from "../../../../src/dashboard/surfaces/activity/activity-view.js";
import { ACTIVITY_SAMPLE_RANGE, activitySample } from "../../../support/fixtures/dashboard/activity-sample.js";
import { useActivityWiring } from "../../../../src/dashboard/state/activity-wiring-adapter.js";
import { clientOf, selection, sources } from "../../../support/helpers/dashboard/activity-wiring-fixtures.js";
import { useRunsInspection, type AnalyticsData } from "../../../../src/dashboard/surfaces/activity/analytics-model.js";
import { AnalyticsRuns, AssistantCharts } from "../../../../src/dashboard/surfaces/activity/analytics-view.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

function Runs({ data, range, workflow, openRunsState }: {
  data: AnalyticsData; range: { from: string; to: string }; workflow: string; openRunsState: "current";
}) {
  const inspection = useRunsInspection(data, range, range, workflow);
  return createElement(AnalyticsRuns, { data, range, workflow, openRunsState, inspection });
}

function assertRunsBuckets(host: HTMLElement, { unit, count, first, last }: {
  unit: string; count: number; first: string; last: string;
}) {
  const runs = host.querySelector(`figure[aria-label="Runs per ${unit}"]`);
  assert.ok(runs);
  assert.equal(runs.querySelector('[role="grid"]')?.getAttribute("aria-label"), `Runs per ${unit}`);
  assert.equal(runs.querySelector("caption")?.textContent, `Runs per ${unit}`);
  assert.equal(runs.querySelector("thead th")?.textContent?.toLowerCase(), unit);
  const bars = [...runs.querySelectorAll('[role="gridcell"]')];
  const rows = [...runs.querySelectorAll("tbody th")].map(row => row.textContent);
  assert.equal(bars.length, count);
  assert.equal(rows.length, count);
  assert.deepEqual([rows[0], rows.at(-1)], unit === "day" ? (count === 7 ? ["Sun 20", "Sat 26"] : ["Aug 28", "Sep 26"]) : [first, last]);
  if (count === 5) assert.equal(rows[2], "Dec 29, 2025 – Jan 4, 2026");
  if (count === 13) assert.equal(rows[4], "Jan 29 – Feb 4, 2026");
  assert.deepEqual(bars.map(bar => bar.getAttribute("aria-label")), rows.map(date => `${date}: Done 0 · Failed 0 · Needs attention 0`));
  assert.deepEqual([...runs.querySelectorAll("thead th")].map(th => th.textContent), [
    unit[0].toUpperCase() + unit.slice(1), "Runs", "Done", "Failed", "Needs attention", "Typical time",
  ]);
  const prefix = unit === "day" ? `${last} · ` : "";
  assert.equal(bars.at(-1)?.getAttribute("aria-description"), `${prefix}Runs 0 · Done — · Failed — · Needs attention — · Typical time —`);
}

it.each([
  { from: "2026-09-20", to: "2026-09-26", unit: "day", ticks: ["Sun", "Wed", "Sat"], first: "Sep 20, 2026", last: "Sep 26, 2026", count: 7 },
  { from: "2026-08-28", to: "2026-09-26", unit: "day", ticks: ["Aug 28", "Sep 12", "Sep 26"], first: "Aug 28, 2026", last: "Sep 26, 2026", count: 30 },
  { from: "2025-12-15", to: "2026-01-15", unit: "week", ticks: ["Dec 15", "Dec 29", "Jan 12"], first: "Dec 15 – 21, 2025", last: "Jan 12 – 15, 2026", count: 5 },
  { from: "2026-01-01", to: "2026-03-31", unit: "week", ticks: ["Jan 1", "Feb 12", "Mar 26"], first: "Jan 1 – 7, 2026", last: "Mar 26 – 31, 2026", count: 13 },
  { from: "2026-01-01", to: "2026-12-31", unit: "period", ticks: ["Jan 1, 2026", "Dec 27, 2026"], first: "Jan 1 – 12, 2026", last: "Dec 27 – 31, 2026", count: 31 },
])("names Runs and Assistant points and table rows from $from through $to", async ({ from, to, unit, ticks, first, last, count }) => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const assistant = { messages: [{ date: to, count: 3 }], actions: [{ date: to, proposed: 2 }] };
  try {
    await act(async () => root.render(createElement("section", { "aria-label": "Runs" }, createElement(Runs, {
      data: { running: 1, typicalSeconds: null, workflows: [], assistant }, range: { from, to }, workflow: "all", openRunsState: "current",
    }), createElement(AssistantCharts, { range: { from, to }, assistant }))));
    assertRunsBuckets(host, { unit, count, first, last });
    for (const [title, name, value] of [["Messages", "Messages", 3], ["Proposed actions", "Proposed", 2]] as const) {
      const label = `${title} per ${unit}`;
      const figure = host.querySelector(`figure[aria-label="${label}"]`);
      assert.ok(figure);
      assert.equal(figure.querySelector("caption")?.textContent, label);
      assert.equal(figure.querySelector("thead th")?.textContent?.toLowerCase(), unit);
      const cells = [...figure.querySelectorAll<HTMLElement>('[role="gridcell"]')];
      assert.equal(cells.length, count);
      assert.deepEqual(cells.map(cell => cell.textContent).filter(Boolean), ticks);
      const dates = [...figure.querySelectorAll("tbody th")].map(row => row.textContent);
      assert.equal(dates.length, count);
      assert.equal(dates[0], first);
      assert.equal(dates.at(-1), last);
      if (from === "2025-12-15") assert.equal(dates[2], "Dec 29, 2025 – Jan 4, 2026");
      assert.deepEqual(cells.map(cell => cell.getAttribute("aria-label")), dates.map((date, i) => `${date}: ${name} ${i === count - 1 ? value : 0}`));
      await act(async () => cells[0].focus());
      await act(async () => cells[0].dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })));
      assert.equal(figure.querySelector("p:nth-child(2)")?.textContent, String(value));
      assert.match(figure.querySelector("p")?.textContent ?? "", new RegExp(last));
      assert.ok(document.activeElement === cells.at(-1));
      assert.equal(document.activeElement?.getAttribute("aria-label"), `${last}: ${name} ${value}`);
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("inspects a Runs bucket in place and restores the right scope after pointer and keyboard use", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const range = ACTIVITY_SAMPLE_RANGE;
  const period = { range, today: range.to, onRange: vi.fn() };
  const onSelection = vi.fn();
  const data = activitySample(range, "normal");
  const heading = () => host.querySelector('[aria-label="Runs history"] [data-analytics-period]')?.textContent;
  const figures = () => [...host.querySelectorAll(".analytics-legend dd")].map(item => [...item.children].map(child => child.textContent).join(" "));
  const selected = () => host.querySelector('section[aria-label="Runs"] [aria-selected="true"]')?.getAttribute("aria-description");
  const commits: unknown[] = [];
  const record = () => {
    commits.push([heading(), selected(), figures()]);
  };
  const show = (report: typeof data) => act(async () => root.render(createElement(Profiler, { id: "Runs", onRender: record },
    createElement(ActivityView, { data: report, period, browsing: { selection: null, onSelection } }))));
  try {
    await show(data);
    const cells = host.querySelectorAll<HTMLElement>('section[aria-label="Runs"] [role="gridcell"]');
    const totals = figures();
    const drills = [...host.querySelectorAll<HTMLButtonElement>(".analytics-legend button")];
    assert.deepEqual(drills.map(button => button.getAttribute("aria-label")), ["Open failed runs", "Open needs attention runs"]);
    assert.deepEqual(commits[0], ["Sep 20 – 26, 2026", undefined, totals]);
    const table = host.querySelector('table[aria-label="Workflows"]')?.textContent;
    const pointer = (i: number, type: string) => act(async () => cells[i].dispatchEvent(new MouseEvent(type, { bubbles: true })));
    const key = (value: string) => act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true })));
    commits.length = 0;
    await pointer(4, "pointerover");
    assert.deepEqual(commits[0], [
      "Sep 24, 2026", "Sep 24, 2026 · Runs 6 · Done 67% · Failed 33% · Needs attention 0% · Typical time 2m 14s",
      ["6", "4 67%", "2 33%", "0 0%", "2m 14s"],
    ]);
    assert.equal(heading(), "Sep 24, 2026");
    assert.deepEqual(figures(), ["6", "4 67%", "2 33%", "0 0%", "2m 14s"]);
    assert.ok(!host.querySelector(".analytics-legend button:enabled"));
    for (const button of drills) {
      assert.ok(button.isConnected && button.disabled);
      await act(async () => button.click());
    }
    assert.equal(onSelection.mock.calls.length, 0);
    assert.ok(!host.querySelector(".ds-chart-tip, .ds-chart-guide, [role=tooltip]"));
    assert.equal(host.querySelector('table[aria-label="Workflows"]')?.textContent, table);
    const bars = [...host.querySelectorAll<HTMLElement>(".analytics-stack")];
    assert.deepEqual(bars.map(bar => bar.style.opacity), ["0.38", "0.38", "0.38", "0.38", "1", "0.38", "0.38"]);
    assert.equal(bars[4].style.filter, "");
    await act(async () => cells[4].dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: cells[0] })));
    assert.equal(heading(), "Sep 20, 2026");
    assert.deepEqual(figures(), ["0", "0 —", "0 —", "0 —", "—"]);
    assert.equal(cells[0].getAttribute("aria-selected"), "true");
    await pointer(4, "pointerdown");
    await act(async () => cells[4].focus());
    await pointer(4, "pointerup");
    await act(async () => cells[4].click());
    await pointer(4, "pointerout");
    assert.equal(heading(), "Sep 20 – 26, 2026");
    assert.deepEqual(figures(), totals);
    assert.equal(host.querySelectorAll(".analytics-legend button").length, 2);
    assert.ok(bars.every(bar => bar.style.opacity === "1"));
    await key("Home");
    assert.equal(heading(), "Sep 20, 2026");
    assert.deepEqual(figures(), ["0", "0 —", "0 —", "0 —", "—"]);
    await pointer(4, "pointerover");
    assert.equal(heading(), "Sep 24, 2026");
    await pointer(4, "pointerout");
    assert.equal(heading(), "Sep 20, 2026");
    await key("ArrowRight");
    assert.equal(heading(), "Sep 21, 2026");
    await key("ArrowLeft");
    assert.equal(heading(), "Sep 20, 2026");
    await key("Escape");
    assert.equal(heading(), "Sep 20 – 26, 2026");
    assert.ok(document.activeElement === cells[0]);
    assert.deepEqual(figures(), totals);
    await key("End");
    assert.equal(heading(), "Sep 26, 2026");
    assert.ok(document.activeElement === cells[6]);
    assert.ok(drills.every(button => button.isConnected && button.disabled));
    await act(async () => cells[6].blur());
    assert.deepEqual(figures(), totals);
    const touch = (type: string) => act(async () => cells[2].dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true }), { pointerType: "touch" })));
    await touch("pointerdown");
    await touch("pointerup");
    await touch("pointerout");
    assert.equal(heading(), "Sep 22, 2026");
    await act(async () => cells[2].blur());
    assert.deepEqual(figures(), totals);
    await pointer(0, "pointerover");
    assert.equal(heading(), "Sep 20, 2026");
    commits.length = 0;
    await show(activitySample(range, "incomplete"));
    assert.deepEqual(commits[0], ["Sep 20 – 26, 2026", undefined, figures()]);
    assert.equal(heading(), "Sep 20 – 26, 2026");
    assert.equal(figures().at(-1), "—");
    await show(data);
    assert.equal(heading(), "Sep 20 – 26, 2026");
    assert.deepEqual(figures(), totals);
    assert.ok(!selected());
    assert.equal(onSelection.mock.calls.length, 0);
    assert.equal(period.onRange.mock.calls.length, 0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("reads the report once and inspects its measured terminal samples without browsing", async () => {
  const selected = selection([{ status: "done", durationMs: 0 }, { status: "failed", durationMs: 42000 }]);
  const client = clientOf(selected);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const period = { range: selected.report, today: selected.report.to, onRange: vi.fn() };
  function Scene() {
    const { data } = useActivityWiring(client, selected.report, null, { enabled: true, sources });
    return createElement(ActivityView, { data, period });
  }
  try {
    await act(async () => root.render(createElement(Scene)));
    const day = host.querySelector<HTMLElement>('section[aria-label="Runs"] [role="gridcell"][aria-label*="Done 1"]');
    assert.ok(day);
    await act(async () => day.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })));
    assert.equal(host.querySelector('[aria-label="Runs history"] [data-analytics-period]')?.textContent, "Aug 3, 2026");
    assert.equal(host.querySelector(".analytics-legend > :last-child dd")?.textContent, "<1s");
    await act(async () => day.dispatchEvent(new MouseEvent("pointerout", { bubbles: true })));
    assert.equal(vi.mocked(client.activityPopulation).mock.calls.length, 1);
    assert.equal(vi.mocked(client.readActivityPopulation).mock.calls.length, 0);
    assert.equal(period.onRange.mock.calls.length, 0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("clears inspection on an equal-length range or workflow change and keeps missing terminal timing absent", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const sample = activitySample(ACTIVITY_SAMPLE_RANGE, "normal");
  assert.ok(sample.state === "loaded");
  const data = { ...sample.report.analytics, bucketTimes: new Map<string | undefined, Map<number, number>>([[undefined, new Map([[1, 60]])]]) };
  const show = (workflow: string, range = ACTIVITY_SAMPLE_RANGE) => act(async () => root.render(createElement("section", { "aria-label": "Runs" }, createElement(Runs, {
    data, range, workflow, openRunsState: "current",
  }))));
  const cells = () => host.querySelectorAll<HTMLElement>('section[aria-label="Runs"] [role="gridcell"]');
  const time = () => host.querySelector(".analytics-legend > :last-child dd")?.textContent;
  try {
    await show("all");
    await act(async () => cells()[1].focus());
    assert.equal(time(), "1m 00s");
    const workflow = data.workflows[0].id;
    await show(workflow);
    assert.ok(!host.querySelector('[aria-selected="true"]'));
    await act(async () => cells()[1].focus());
    assert.equal(time(), "—");
    await show(workflow, { from: "2026-09-19", to: "2026-09-25" });
    assert.ok(!host.querySelector('[aria-selected="true"]'));
    assert.equal(host.querySelectorAll('section[aria-label="Runs"] [tabindex="0"]').length, 1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
