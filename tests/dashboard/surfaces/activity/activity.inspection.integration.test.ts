// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, it } from "vitest";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { ActivityReport } from "../../../../src/dashboard/surfaces/activity/activity.js";
import { analyticsClock, analyticsPeriodLabel, shiftDate } from "../../../../src/dashboard/surfaces/activity/analytics-model.js";
import { searchPartitionDay } from "../../../../src/models/dashboard/search-calendar.js";
import { createDashboardAppMount } from "../../../support/helpers/dashboard/dashboard-app-mount.js";
import { EXECUTOR_EID } from "../../../support/helpers/executor-sessions.js";
import { buttonsIn, createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();
afterEach(world.cleanup, 60_000);

it("inspects Runs days while links and the export caption keep the selected period", async () => {
  const relay = await world.open();
  relay.breakUcpath();
  const runId = await relay.start("person-lookup", { mode: "search", crmCheck: true, keepNonHdh: false, includeCrmDates: true, emplId: EXECUTOR_EID });
  await relay.ends(runId, "failed");
  await relay.client.readProfileSession();
  const today = searchPartitionDay(new Date((await relay.client.bootstrap()).serverClock.now));
  const from = shiftDate(today, -6);
  const period = analyticsPeriodLabel({ from, to: today });
  const report = await relay.client.activityPopulation(from, today);
  const run = report.population.find(row => row.runId === runId);
  assert.ok(run && run.durationMs !== null);
  const day = analyticsPeriodLabel({ from: run.day, to: run.day });
  const typical = analyticsClock(run.durationMs / 1000);
  try {
    await screen.mountSurface(relay.client, createElement(TooltipProvider, null,
      createElement(ActivityReport, { client: relay.client, today, range: "", onRange() {} })));
    const runs = document.querySelector('[aria-label="Runs history"]');
    assert.ok(runs);
    const chart = await relay.waitFor(() => runs.querySelector('figure[aria-label="Runs per day"]'), "Runs chart");
    const cells = [...chart.querySelectorAll<HTMLElement>('[role="gridcell"]')];
    assert.equal(cells.length, 7);
    const occupied = cells.find(cell => cell.getAttribute("aria-label")?.includes("Failed 1"));
    const empty = cells.find(cell => cell.getAttribute("aria-label")?.includes("Failed 0"));
    assert.ok(occupied && empty);
    const shown = () => runs.querySelector("[data-analytics-period]")?.textContent;
    const dates = runs.querySelector('button[aria-label$=" Dates"]');
    assert.ok(dates);
    const figures = () => [...chart.querySelectorAll("dl dd")].map(node => [...node.querySelectorAll("span")].map(value => value.textContent));
    const full = [["1"], ["0", "0%"], ["1", "100%"], ["0", "0%"], [typical]];
    const emptyLabel = analyticsPeriodLabel({ from, to: from });
    assert.equal(shown(), period);
    assert.deepEqual(figures(), full);

    await act(async () => empty.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
    assert.equal(shown(), emptyLabel);
    assert.equal(dates.getAttribute("aria-label"), `${emptyLabel} · Last 7 days Dates`);
    assert.equal(dates.getAttribute("aria-description"), `Selected period: ${period}`);
    assert.deepEqual(figures(), [["0"], ["0", "—"], ["0", "—"], ["0", "—"], ["—"]]);
    assert.equal(empty.getAttribute("aria-selected"), "true");
    assert.ok(chart.querySelector('[style*="opacity: 0.38"]'));
    await act(async () => empty.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse", relatedTarget: document.body })));
    assert.equal(shown(), period);
    assert.deepEqual(figures(), full);

    await act(async () => occupied.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
    assert.equal(shown(), day);
    const escape = () => new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    const dismiss = escape();
    await act(async () => document.body.dispatchEvent(dismiss));
    assert.ok(dismiss.defaultPrevented);
    assert.equal(shown(), period);
    assert.deepEqual(figures(), full);
    assert.ok(document.body.dispatchEvent(escape()));

    await act(async () => occupied.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" })));
    await act(async () => occupied.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "touch", relatedTarget: document.body })));
    assert.equal(shown(), day);
    assert.deepEqual(figures(), full);
    assert.equal(occupied.getAttribute("aria-label"), `${day}: Runs 1 · Done 0 · 0% · Failed 1 · 100% · Needs attention 0 · 0% · Typical time ${typical}`);
    const download = buttonsIn(document).find(button => button.textContent === "Export");
    const caption = download?.getAttribute("aria-describedby");
    assert.ok(caption);
    assert.equal(document.getElementById(caption)?.textContent, `Full report · All workflows · ${period}`);
    await act(async () => occupied.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerType: "touch" })));
    assert.equal(shown(), period);
    await act(async () => occupied.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" })));
    assert.equal(shown(), day);
    await act(async () => document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" })));
    assert.equal(shown(), period);
    assert.equal(dates.getAttribute("aria-label"), `${period} · Last 7 days Dates`);
    assert.equal(dates.getAttribute("aria-description"), null);
    await act(async () => occupied.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })));
    assert.ok(document.activeElement === cells[0]);
    assert.equal(shown(), emptyLabel);
    await act(async () => cells[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    assert.ok(document.activeElement === cells[0]);
    assert.equal(shown(), period);
    assert.deepEqual(figures(), full);

    const failed = buttonsIn(chart).find(button => button.getAttribute("aria-label") === "Open failed runs");
    assert.ok(failed);
    await act(async () => {
      occupied.focus();
      failed.click();
    });
    await relay.waitFor(() => document.querySelector('[aria-label="Analytics runs"] tbody tr'), "period failure list");
    assert.equal(document.querySelector('[aria-label="Analytics report"] [data-analytics-period]')?.textContent, period);
    assert.deepEqual(relay.stored.runs(), [{ runId, state: "terminal", outcome: "failed" }]);
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    await screen.dispose();
  }
}, 180_000);
