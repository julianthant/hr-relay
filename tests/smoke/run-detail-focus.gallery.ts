import type { Page } from "@playwright/test";
import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

async function showRun(page: Page, story: string) {
  await page.goto("/");
  await page.evaluate(id => {
    const render: unknown = Reflect.get(window, "mount");
    if (typeof render !== "function") throw new Error("Missing gallery mount");
    Reflect.apply(render, window, [{ story: `run-panel/${id}` }]);
  }, story);
}

for (const viewport of DESKTOP_VIEWPORTS) {
  test(`Jump to latest survives tabbing through a selected transaction at ${viewport.width}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await showRun(page, "found/selected");
    await page.getByRole("radio", { name: "Select transaction T009000001" }).check();
    const latest = page.getByRole("button", { name: "Jump to latest" });
    await expect(latest).toBeVisible();
    const original = await latest.elementHandle();
    for (let i = 0; i < 30 && !await original.evaluate(node => node === document.activeElement); i++) {
      await page.keyboard.press("Tab");
    }
    await expect(latest).toBeFocused();
    expect(await original.evaluate(node => node === document.activeElement)).toBe(true);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("region", { name: "Run logs", exact: true })).toBeFocused();
    await expect(latest).toBeHidden();
  });

  for (const story of ["after-append", "long-run"]) {
    test(`Tab keeps the original screenshot trigger in ${story} at ${viewport.width}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await showRun(page, `member/${story}`);
      const first = page.getByRole("button", { name: "Enlarge screenshot captured at 09:00:01" });
      const original = await first.elementHandle();
      await page.getByRole("region", { name: "Run logs", exact: true }).press("Tab");
      await expect(first).toBeFocused();
      expect(await original.evaluate(node => node === document.activeElement)).toBe(true);
      await page.keyboard.press("Tab");
      await expect(page.getByRole("button", { name: "Enlarge screenshot captured at 09:02:01" })).toBeFocused();
    });
  }

  test(`Relationship keeps keyboard choices inside the menu at ${viewport.width}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await showRun(page, "review-notice/field-menu");
    const field = page.getByRole("combobox", { name: "Relationship" });
    await field.press("Enter");
    const list = page.getByRole("listbox");
    await expect(list).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("End");
    const last = list.getByRole("option", { name: "Other", exact: true });
    await expect(last).toBeFocused();
    await expect(last).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await expect(field).toBeFocused();
  });
}
