import type { Page } from "@playwright/test";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

async function mount(page: Page, story: string) {
  await page.goto("/");
  await page.evaluate(id => {
    const mount: unknown = Reflect.get(window, "mount");
    if (typeof mount !== "function") throw new Error("Missing gallery mount");
    Reflect.apply(mount, window, [{ story: id }]);
  }, story);
}

for (const width of [1024, 1440]) {
  test(`hidden sidebar clears the first notice exactly once at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    await mount(page, "notifications/bell-collapsed/deletion");
    const controls = await page.locator(".workspace-rail").boundingBox();
    const notice = await page.locator("main [data-notice]").boundingBox();
    expect(controls && notice && notice.y >= controls.y + controls.height).toBe(true);
    await expect(page.locator(".dashboard-queue-column")).toHaveCSS("margin-top", "0px");
  });

  test(`a refusal preserves the spreadsheet failure and result position at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    await mount(page, "shell/search/sheets-unavailable");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    const run = page.locator('[data-value^="run:"]').first();
    await run.scrollIntoViewIfNeeded();
    const before = await run.boundingBox();
    expect(before).not.toBeNull();
    await run.click();
    const notice = page.locator(".search-palette-notice");
    await expect(notice).toContainText("Could not load spreadsheets");
    await expect(notice).toContainText("Could not open this run");
    expect(await run.boundingBox()).toEqual(before);
    await expect(page.getByRole("listbox").locator(".search-palette-notice")).toHaveCount(0);
  });

  test(`hidden decisions use the existing header space at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    await mount(page, "shell/header/decisions");
    const options = page.getByRole("button", { name: /^Options/ });
    const title = page.locator(".queue-header-title");
    const heading = await title.boundingBox();
    expect(heading).not.toBeNull();
    const before = await options.boundingBox();
    expect(before).not.toBeNull();
    const decisions = page.getByRole("button", { name: "2 need you" });
    await decisions.press("Enter");
    await expect(decisions).toHaveCount(0);
    await expect(page.locator("[data-queue-batch-id]")).toHaveCount(1);
    expect(await options.boundingBox()).toEqual(before);
    expect(await title.boundingBox()).toEqual(heading);
    await options.press("Enter");
    await page.keyboard.press("End");
    await page.getByRole("menuitem", { name: /^Status/ }).press("ArrowRight");
    const menu = page.getByRole("menu", { name: "Filter by status" });
    await expect(menu.getByRole("menuitemcheckbox", { name: /^Needs you or failed/ })).toHaveText("Needs you or failed2");
    await expect(menu.getByRole("menuitemcheckbox", { name: /^Waiting on you/ })).toHaveText("Waiting on you1");
    await expect(menu.getByRole("menuitemcheckbox", { name: /^Write parked/ })).toHaveText("Write parked2");
  });

  test(`worker refusal keeps the panel height at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    await mount(page, "sessions/bar/ready");
    const panel = page.locator(".session-console");
    const bounds = await panel.boundingBox();
    expect(bounds).not.toBeNull();
    const card = page.getByRole("article").first();
    const before = await card.boundingBox();
    expect(before).not.toBeNull();
    for (const story of ["sessions/bar/loading", "sessions/combination/adding-empty", "sessions/operation/refused"]) {
      await mount(page, story);
      expect(await panel.boundingBox()).toEqual(bounds);
    }
    await expect(card.getByRole("alert")).toHaveText("Review the current state");
    expect(await card.boundingBox()).toEqual(before);
  });
}
