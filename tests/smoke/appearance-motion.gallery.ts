import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";
import { mount } from "../support/helpers/dashboard/smoke/gallery-mount.js";

function inputWrites(element: Element) {
  const observer = new MutationObserver(() => {});
  observer.observe(element, { attributeFilter: ["data-hub-input"] });
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
  document.dispatchEvent(new Event("pointerdown"));
  const count = observer.takeRecords().length;
  observer.disconnect();
  return count;
}

test("Appearance shares input handling and respects reduced motion with Animations on", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await mount(page, "settings/section/general");
  const control = page.locator('[data-settings-path="appearance.animations"] .ds-switch-control');
  const animations = page.getByRole("switch", { name: "Animations", exact: true });
  const html = page.locator("html");
  await expect(control).toBeVisible();
  await expect(animations).not.toBeChecked();
  await expect(html).toHaveAttribute("data-motion", "off");
  await expect(control).toHaveCSS("transition-duration", "0s");
  expect(await html.evaluate(inputWrites)).toBe(2);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await animations.press("Space");
  await expect(animations).toBeChecked();
  await expect(html).toHaveAttribute("data-motion", "on");
  await expect(control).toHaveCSS("transition-duration", "0s");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(control).not.toHaveCSS("transition-duration", "0s");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(control).toHaveCSS("transition-duration", "0s");
  await expect(html).toHaveAttribute("data-motion", "on");
  await page.evaluate(() => {
    const unmount: unknown = Reflect.get(window, "unmount");
    if (typeof unmount !== "function") throw new Error("Missing gallery unmount");
    Reflect.apply(unmount, window, []);
  });
  expect(await html.evaluate(inputWrites)).toBe(0);
});
