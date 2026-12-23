import type { Page } from "@playwright/test";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

const WIDTHS = [1024, 1280, 1440] as const;
const STATES = ["refreshing", "refresh-failed", "evidence-missing", "answer-unseen", "unconfirmed"] as const;
const CONTROLS = ["Pause Alex Morgan", "Stop Alex Morgan", "Search logs", "More actions"] as const;

async function controlsAt(page: Page) {
  const boxes: Record<string, number | undefined> = {};
  for (const name of CONTROLS) boxes[name] = (await page.getByRole("button", { name, exact: true }).boundingBox())?.x;
  return boxes;
}

for (const width of WIDTHS) {
  test(`the run header keeps its controls in place in every state at ${width}`, async ({ mount, page }) => {
    await page.setViewportSize({ width, height: 720 });
    await mount("run-panel/member/loaded");
    const still = await controlsAt(page);
    const panel = await page.getByRole("region", { name: "Selected run logs" }).boundingBox();
    expect(panel).not.toBeNull();
    for (const x of Object.values(still)) expect(x).toBeLessThan((panel?.x ?? 0) + (panel?.width ?? 0) - 28);
    for (const state of STATES) {
      await mount(`run-panel/member/${state}`);
      expect(await controlsAt(page), state).toEqual(still);
      const title = await page.getByRole("heading", { name: "Alex Morgan" }).boundingBox();
      expect(title?.width, `${state}: the title keeps a readable width`).toBeGreaterThanOrEqual(80);
    }
  });

  test(`a failed refresh reads without hovering at ${width}`, async ({ mount, page }) => {
    await page.setViewportSize({ width, height: 720 });
    await mount("run-panel/member/answer-unseen");
    const cut = await page.locator("[data-log-marks]").evaluate(marks => marks.scrollWidth > marks.clientWidth
      || [...marks.children].some(mark => mark.getBoundingClientRect().left < marks.getBoundingClientRect().left - 1));
    expect(cut, "marks cut off").toBe(false);
    await expect(page.getByRole("alert")).toHaveText("Couldn't refresh logs");
  });
}

test("the reason a run cannot start is on screen when its recorded steps open at the end", async ({ mount, page }) => {
  await mount("run-panel/logs/not-starting");
  await page.getByRole("region", { name: "Run logs" }).evaluate(region => { region.scrollTop = region.scrollHeight; });
  await expect(page.getByText("Add your UCPath sign-in in Settings.")).toBeInViewport({ ratio: 1 });
});
