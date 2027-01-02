// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, it, vi } from "vitest";
import { ActivityView } from "../../../../src/dashboard/surfaces/activity/activity-view.js";
import { ACTIVITY_SAMPLE_RANGE, ACTIVITY_SAMPLE_TODAY, activitySample } from "../../../support/fixtures/dashboard/activity-sample.js";
import { createDashboardAppMount } from "../../../support/helpers/dashboard/dashboard-app-mount.js";

const screen = createDashboardAppMount();
afterEach(async () => {
  await screen.dispose();
  vi.restoreAllMocks();
});

async function openRunsChart() {
  await screen.mount(createElement(ActivityView, {
    data: activitySample(ACTIVITY_SAMPLE_RANGE, "normal"),
    period: { range: ACTIVITY_SAMPLE_RANGE, today: ACTIVITY_SAMPLE_TODAY, onRange() {} },
  }));
  const card = document.querySelector<HTMLElement>('figure[aria-label="Runs per day"]');
  const plot = card?.querySelector<HTMLElement>('[role="grid"]');
  const cell = plot?.querySelector<HTMLElement>('[role="gridcell"]');
  assert.ok(card && plot && cell);
  const tip = () => card.querySelector<HTMLElement>(".ds-chart-tip");
  const enter = () => act(async () => cell.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
  const leave = () => act(async () => cell.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse", relatedTarget: document.body })));
  return { card, plot, cell, tip, enter, leave };
}

it("measures the Runs card again for each inspection and keeps the day details inside it", async () => {
  const { card, plot, cell, tip, enter, leave } = await openRunsChart();
  const size = { width: 0, height: 0, cellLeft: 0 };
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(256);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(120);
  Object.defineProperties(card, { clientWidth: { get: () => size.width }, clientHeight: { get: () => size.height } });
  card.getBoundingClientRect = () => new DOMRect(100, 50, size.width, size.height);
  plot.getBoundingClientRect = () => new DOMRect(136, 90, size.width - 52, 160);
  cell.getBoundingClientRect = () => new DOMRect(size.cellLeft, 90, 40, 160);
  for (const { left, top, ...next } of [
    { width: 600, height: 300, cellLeft: 180, left: "114px", top: "40px" },
    { width: 360, height: 150, cellLeft: 180, left: "8px", top: "22px" },
    { width: 600, height: 136, cellLeft: 480, left: "130px", top: "8px" },
  ]) {
    Object.assign(size, next);
    await enter();
    assert.deepEqual([tip()?.style.left, tip()?.style.top], [left, top]);
    const box = tip();
    assert.ok(box);
    assert.ok(Number.parseInt(box.style.left, 10) + box.offsetWidth <= size.width - 8);
    assert.ok(Number.parseInt(box.style.top, 10) + box.offsetHeight <= size.height - 8);
    await leave();
    assert.ok(tip() === null);
  }
});

it("stops listening for dismissal when the Runs chart unmounts during an inspection", async () => {
  const { plot, cell, tip, enter } = await openRunsChart();
  await enter();
  const shown = tip();
  assert.ok(shown);
  const checked = vi.spyOn(plot, "contains");
  const press = (target: Element) => act(async () => target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" })));
  await press(cell);
  assert.equal(checked.mock.calls.length, 1);
  assert.ok(tip() === shown);

  const dismiss = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  await act(async () => document.body.dispatchEvent(dismiss));
  assert.equal(dismiss.defaultPrevented, true);
  assert.ok(tip() === null);
  await enter();
  assert.ok(tip());
  await screen.dispose();
  checked.mockClear();
  await press(document.body);
  assert.equal(checked.mock.calls.length, 0);
  const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  await act(async () => document.body.dispatchEvent(escape));
  assert.equal(escape.defaultPrevented, false);
});
