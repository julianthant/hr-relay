import type { Page } from "@playwright/test";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

async function asMacWindow(page: Page) {
  await page.evaluate(() => {
    document.body.setAttribute("data-mac-window", "");
    document.body.style.setProperty("--window-lights", "90px");
  });
}

for (const [story, brand] of [["sign-in/step/duo", ".hub-onboarding .brand"], ["sign-in/setup/not-started", ".hub-duo-setup .setup-brand"]] as const) {
  test(`${story} keeps the logo clear of the Mac window buttons`, async ({ mount, page }) => {
    await mount(story);
    const logo = page.locator(`${brand} svg`);
    await expect(logo).toBeVisible();
    await asMacWindow(page);
    await expect.poll(async () => (await logo.boundingBox())?.x).toBe(90);
  });
}

test("a notice under the drag strip of the Mac window takes the click", async ({ mount, page }) => {
  await mount("sessions/toast/stack");
  const notice = page.locator('[data-slot="toast"]').first();
  await expect(notice).toBeVisible();
  await asMacWindow(page);
  await expect(notice).toHaveCSS("-webkit-app-region", "no-drag");
});

test("keeps a refused save above the Mac settings scroll area", async ({ page }) => {
  await page.goto("/");
  await asMacWindow(page);
  await page.evaluate(() => {
    const mount: unknown = Reflect.get(window, "mount");
    if (typeof mount !== "function") throw new Error("Missing gallery mount");
    Reflect.apply(mount, window, [{ story: "settings/save/refused" }]);
  });
  await page.locator('[data-settings-path="preferences.notifications.failures"] [role="switch"]').click();
  const notice = page.locator(".settings-save-problem");
  await expect(notice).toHaveText("Settings not saved");
  const box = await notice.boundingBox();
  const content = await page.locator(".settings-content").boundingBox();
  if (!box || !content) throw new Error("Missing settings notice or page");
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(content.y);
});
