import type { Locator, Page } from "@playwright/test";
import { expect, saveStateFrame, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

const STORY = "run-panel/timeline/hover-card";

test.use({ viewport: { width: 1280, height: 720 } });

test("the running step's card lists its substeps and a step without substeps shows its name and state", async ({ mount, page }) => {
  await mount(STORY);
  const timeline = page.getByRole("navigation", { name: "Run timeline" });
  await timeline.getByRole("button", { name: /^Read timecard · / }).focus();
  const card = page.locator(".log-step-card");
  await expect(card).toBeVisible();
  await expect(card.getByRole("list", { name: "Read timecard substeps" }).getByRole("listitem")).toHaveCount(2);
  await saveStateFrame(page, `${STORY}/running`, 1280);
  await timeline.getByRole("group", { name: /^Finalize document · / }).focus();
  await expect(card).toContainText("Finalize document");
  await expect(card.getByRole("listitem")).toHaveCount(0);
  const [cardBox, panelBox] = [await card.boundingBox(), await timeline.boundingBox()];
  expect(cardBox!.x + cardBox!.width, "the last step's card ends inside the panel").toBeLessThanOrEqual(panelBox!.x + panelBox!.width);
  expect(cardBox!.x).toBeGreaterThanOrEqual(panelBox!.x);
  await saveStateFrame(page, `${STORY}/no-substeps`, 1280);
});

const timelineOf = (page: Page) => page.getByRole("navigation", { name: "Run timeline" });

function shownCaptions(timeline: Locator) {
  return timeline.locator(".log-meta > span").evaluateAll(captions => captions.filter(node => getComputedStyle(node).visibility === "visible").map(node => {
    const before = getComputedStyle(node, "::before").content.replace("attr(data-step)", `"${node.getAttribute("data-step") ?? ""}"`);
    return [...before.matchAll(/"([^"]*)"/gu)].map(([, text]) => text).join("") + (node.textContent ?? "");
  }));
}

function stripLayout(timeline: Locator) {
  return timeline.evaluate(nav => {
    const cells = [...nav.querySelectorAll("li")].map(cell => cell.getBoundingClientRect());
    const widths = cells.map(cell => cell.width);
    return { height: nav.getBoundingClientRect().height, cells: cells.length, rows: new Set(cells.map(cell => cell.top)).size, spread: Math.max(...widths) - Math.min(...widths) };
  });
}

const NAMES = ["Extract", "Check", "Timecard", "Approve", "Terminations", "UCPath", "Finalize"];
const DURATIONS = ["15s", "13s", "44s", "Partly recorded"];
const CAPTIONS = [
  { story: "passed-approval", narrow: ["UCPath · In progress"], wide: [...DURATIONS, "8s", "In progress"] },
  { story: "passed-approval-waiting", narrow: ["Terminations · Waiting"], wide: [...DURATIONS, "Waiting"] },
  { story: "passed-approval-paused", narrow: [...DURATIONS, "8s", "Paused"], wide: [...DURATIONS, "8s", "Paused"] },
];

for (const { story, narrow, wide } of CAPTIONS) {
  test(`${story} names its current step beside the status at both widths and keeps every step name`, async ({ mount, page }) => {
    await mount(`run-panel/timeline/${story}`);
    const timeline = timelineOf(page);
    await expect.poll(() => shownCaptions(timeline)).toEqual(wide);
    const before = await stripLayout(timeline);
    expect([before.cells, before.rows]).toEqual([7, 1]);
    expect(before.spread).toBeLessThan(1);
    await page.setViewportSize({ width: 1024, height: 720 });
    await expect.poll(() => shownCaptions(timeline)).toEqual(narrow);
    await expect(timeline.locator("[data-one-line]")).toHaveText(NAMES);
    for (const name of await timeline.locator("[data-one-line]").all()) await expect(name).toBeVisible();
    const cut = await timeline.locator("[data-one-line]", { hasText: "Terminations" }).evaluate(node =>
      [node.scrollWidth > node.clientWidth, getComputedStyle(node).textOverflow]);
    expect(cut).toEqual([true, "ellipsis"]);
    const after = await stripLayout(timeline);
    expect([after.height, after.cells, after.rows]).toEqual([before.height, 7, 1]);
    expect(after.spread).toBeLessThan(1);
    await page.setViewportSize({ width: 1280, height: 720 });
    await expect.poll(() => shownCaptions(timeline)).toEqual(wide);
  });
}

test("a cut step name shows in full on keyboard focus and on hover at 1024", async ({ mount, page }) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  await mount("run-panel/timeline/passed-approval");
  const step = timelineOf(page).getByRole("button", { name: /^Pending terminations · Done · / });
  const title = page.locator(".log-step-card-title");
  await step.focus();
  await expect(title).toHaveText("Pending terminations");
  await page.keyboard.press("Escape");
  await expect(title).toHaveCount(0);
  await timelineOf(page).getByRole("button", { name: /^UCPath transaction · / }).hover();
  await expect(title).toHaveText("UCPath transaction");
});
