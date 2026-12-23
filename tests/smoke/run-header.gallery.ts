import type { Page } from "@playwright/test";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

const WIDTHS = [1024, 1280, 1440] as const;
const STATES = ["refreshing", "refresh-failed", "evidence-missing", "answer-in-view", "answer-out-of-view", "all-notices", "unconfirmed"] as const;
const CONTROLS = ["Back to Emergency Contact batch", "Pause Alex Morgan", "Stop Alex Morgan", "Search logs", "More actions"] as const;

async function controlsAt(page: Page) {
  const boxes: Record<string, unknown> = {};
  for (const name of CONTROLS) boxes[name] = await page.getByRole("button", { name, exact: true }).boundingBox();
  return boxes;
}

for (const width of WIDTHS) {
  test(`the run header keeps its controls in place in every state at ${width}`, async ({ mount, page }) => {
    await page.setViewportSize({ width, height: 720 });
    await mount("run-panel/member/loaded");
    const still = await controlsAt(page);
    const title = page.getByRole("heading", { name: "Alex Morgan" });
    expect((await title.boundingBox())?.width, "the name keeps a readable width").toBeGreaterThanOrEqual(64);
    const header = page.locator("header", { has: title });
    expect(await header.evaluate(node => node.scrollWidth <= node.clientWidth), "every control is inside the panel").toBe(true);
    for (const state of STATES) {
      await mount(`run-panel/member/${state}`);
      expect(await controlsAt(page), state).toEqual(still);
    }
  });

  test(`every header notice reads without hovering at ${width}`, async ({ mount, page }) => {
    await page.setViewportSize({ width, height: 720 });
    await mount("run-panel/member/all-notices");
    for (const words of ["Couldn't refresh logs", "Decision details unavailable", "Not confirmed"]) {
      const notice = page.getByText(words, { exact: true });
      await expect(notice).toBeInViewport({ ratio: 1 });
      expect(await notice.evaluate(node => node.scrollWidth <= node.clientWidth || getComputedStyle(node).display === "inline"), words).toBe(true);
    }
  });

  test(`the log lines hold still when an unconfirmed answer scrolls out of view at ${width}`, async ({ mount, page }) => {
    await page.setViewportSize({ width, height: 720 });
    await mount("run-panel/member/answer-in-view");
    await expect(page.getByText("Not confirmed", { exact: true })).toBeHidden();
    const region = page.getByRole("region", { name: "Run logs", exact: true });
    const before = await region.boundingBox();
    await mount("run-panel/member/answer-out-of-view");
    await expect(page.getByText("Not confirmed", { exact: true })).toBeVisible();
    expect(await region.boundingBox()).toEqual(before);
  });
}

test("the reason a run cannot start is on screen when its recorded steps open at the end", async ({ mount, page }) => {
  await mount("run-panel/logs/not-starting");
  await page.getByRole("region", { name: "Run logs", exact: true }).evaluate(region => { region.scrollTop = region.scrollHeight; });
  await expect(page.getByText("Add your UCPath sign-in in Settings.")).toBeInViewport({ ratio: 1 });
});
