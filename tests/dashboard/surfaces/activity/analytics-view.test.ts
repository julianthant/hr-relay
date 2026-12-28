// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it } from "vitest";
import { AnalyticsSections } from "../../../../src/dashboard/surfaces/activity/analytics-view.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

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
    await act(async () => root.render(createElement(AnalyticsSections, {
      data: { running: 1, typicalSeconds: null, workflows: [], assistant }, range: { from, to }, workflow: "all", openRunsState: "current",
    })));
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
      assert.ok(document.activeElement === cells.at(-1));
      assert.equal(document.activeElement?.getAttribute("aria-label"), `${last}: ${name} ${value}`);
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
