import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

for (const width of [1024, 1440]) {
  test(`hidden sidebar clears the first notice exactly once at ${width}`, async ({ page, mount }) => {
    await page.setViewportSize({ width, height: 720 });
    await mount("notifications/bell-collapsed/deletion");
    const controls = await page.locator(".workspace-rail").boundingBox();
    const notice = await page.locator("main [data-notice]").boundingBox();
    expect(controls && notice && notice.y >= controls.y + controls.height).toBe(true);
    await expect(page.locator(".dashboard-queue-column")).toHaveCSS("margin-top", "0px");
  });

  test(`a refusal preserves the spreadsheet failure and result position at ${width}`, async ({ page, mount }) => {
    await page.setViewportSize({ width, height: 720 });
    await mount("shell/search/sheets-unavailable");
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

  test(`worker refusal keeps the panel height at ${width}`, async ({ page, mount }) => {
    await page.setViewportSize({ width, height: 720 });
    await mount("sessions/bar/ready");
    const card = page.getByRole("article").first();
    const before = await card.boundingBox();
    expect(before).not.toBeNull();
    await mount("sessions/operation/refused");
    await expect(card.getByRole("alert")).toHaveText("Review the current state");
    expect(await card.boundingBox()).toEqual(before);
  });
}
