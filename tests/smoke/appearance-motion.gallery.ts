import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

test("Appearance shares input handling and respects reduced motion with Animations on", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => {
    const mount: unknown = Reflect.get(window, "mount");
    if (typeof mount !== "function") throw new Error("Missing gallery mount");
    Reflect.apply(mount, window, [{ story: "settings/section/general" }]);
  });
  const control = page.locator('[data-settings-path="appearance.animations"] .ds-switch-control');
  const html = page.locator("html");
  await expect(control).toBeVisible();
  await expect(html).toHaveAttribute("data-motion", "off");
  await expect(control).toHaveCSS("transition-duration", "0s");
  const writes = await html.evaluate(element => {
    const observer = new MutationObserver(() => {});
    observer.observe(element, { attributeFilter: ["data-hub-input"] });
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
    document.dispatchEvent(new Event("pointerdown"));
    const count = observer.takeRecords().length;
    observer.disconnect();
    return count;
  });
  expect(writes).toBe(2);
  await page.getByRole("switch", { name: "Animations", exact: true }).press("Space");
  await expect(html).toHaveAttribute("data-motion", "on");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(control).not.toHaveCSS("transition-duration", "0s");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(control).toHaveCSS("transition-duration", "0s");
  await expect(html).toHaveAttribute("data-motion", "on");
});
