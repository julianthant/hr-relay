/** A browser set to another language reads React Aria's English strings, with its own date formats. */
import { expect, test } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";

test.use({ scenario: "live-lifecycle", locale: "fr-FR" });

test("a browser in another language falls back to English labels", async ({ dashboard, page }) => {
  await dashboard.open();
  await expect(dashboard.queue).toBeVisible();
  expect(await page.evaluate(() => navigator.language)).toBe("fr-FR");
  const options = page.getByRole("button", { name: /^Options/ });
  await options.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: /^Date/ }).focus();
  await page.keyboard.press("ArrowRight");
  const calendar = page.getByRole("menu", { name: "Pick a date" });
  await expect(calendar.getByRole("button", { name: /^Today, (lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche) / })).toBeVisible();
  await expect(page.locator('[aria-label=""]')).toHaveCount(0);
});
