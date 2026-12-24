import type { Page } from "@playwright/test";
import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, saveStateFrame, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

const STORY = "queue/row/buttons";
const RUNNING = "Alexandria Montgomery-Rivera, rehire eligibility";

const shownButtons = (page: Page) => page.locator("[data-queue-row-actions] button:visible")
  .evaluateAll(buttons => buttons.map(button => button.getAttribute("aria-label")));

const boxes = (page: Page) => page.locator("[data-queue-body], [data-queue-title-head], [data-queue-line], [data-queue-members] tr")
  .evaluateAll(parts => parts.map(part => {
    const box = part.getBoundingClientRect();
    return [box.x, box.y, box.width, box.height];
  }));

for (const viewport of DESKTOP_VIEWPORTS) {
  test(`row buttons take the place of the time and move nothing at ${viewport.width}`, async ({ mount, page }) => {
    await page.setViewportSize(viewport);
    await mount(STORY);
    const row = (title: string) => page.locator('[role="group"]:has(> [data-queue-open])', { has: page.locator("[data-queue-title-head]", { hasText: title }) });
    await expect(row(RUNNING)).toBeVisible();
    const resting = await boxes(page);
    expect(await shownButtons(page)).toEqual([]);

    await row(RUNNING).hover();
    expect(await shownButtons(page)).toEqual(["Pause", "Cancel run"]);
    await expect(row(RUNNING).locator("[data-queue-time]")).toBeHidden();
    expect(await boxes(page)).toEqual(resting);
    const [name, buttons] = await Promise.all([row(RUNNING).locator("[data-demo-row-title]").boundingBox(), row(RUNNING).locator("[data-queue-row-actions]").boundingBox()]);
    expect((name?.x ?? 0) + (name?.width ?? 0), "a long name ends before the buttons").toBeLessThanOrEqual(buttons?.x ?? 0);
    await saveStateFrame(page, STORY, viewport.width);

    await row("Gray Novak").hover();
    expect(await shownButtons(page)).toEqual(["Rerun", "Delete run"]);
    await row("Blake Moreno").hover();
    expect(await shownButtons(page)).toEqual([]);
    await expect(row("Blake Moreno").locator("[data-queue-time]")).toBeVisible();
    await page.locator("[data-queue-members] tr", { hasText: "Okafor, Chinedu" }).hover();
    expect(await shownButtons(page)).toEqual(["Cancel run"]);
    expect(await boxes(page)).toEqual(resting);

    await page.mouse.move(0, 0);
    await expect(page.locator("[data-queue-row-actions] button:visible")).toHaveCount(0);
    await row(RUNNING).locator("[data-queue-open]").focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    expect(await shownButtons(page)).toEqual(["Pause", "Cancel run"]);
    await page.keyboard.press("Tab");
    await expect(row(RUNNING).getByRole("button", { name: "Pause" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(row(RUNNING).getByRole("button", { name: "Cancel run" })).toBeFocused();
    expect(await boxes(page)).toEqual(resting);
  });
}
