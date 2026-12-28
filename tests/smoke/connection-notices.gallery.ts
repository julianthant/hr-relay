import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";
import { mount } from "../support/helpers/dashboard/smoke/gallery-mount.js";

for (const width of [1024, 1440]) {
  test(`the outage stays reachable in a full stack and respects a dialog at ${width}`, async ({ page }) => {
    await mount(page, "shell/banner/loaded-outage", width);
    const advance = page.getByRole("button", { name: "Advance" });
    const details = page.getByRole("button", { name: "Details" });
    const stack = page.locator('[data-slot="toast"]:not([data-ending-style]):not([data-limited])');
    const warning = page.locator('[data-slot="toast"]', { hasText: "Could not reach Relay, reconnecting" });
    await advance.click();
    await expect(warning).toBeVisible();
    expect(await warning.locator('[data-slot="toast-title"]').evaluate(title => title.scrollWidth <= title.clientWidth)).toBe(true);
    await advance.click();
    await expect(advance).toBeFocused();
    await expect(stack).toHaveText(["Third", "Second", "Could not reach Relay, reconnecting"]);
    await details.click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(warning).toBeHidden();
    await page.keyboard.press("Escape");
    await expect(details).toBeFocused();
    await page.keyboard.press("F6");
    await page.keyboard.press("Tab");
    await expect(stack.first()).toBeFocused();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(warning).toBeFocused();
    await expect(warning).toHaveCSS("opacity", "1");
    await expect(warning.locator('[data-slot="toast-content"]')).toHaveCSS("opacity", "1");
    await expect(warning).toBeInViewport({ ratio: 1 });
    await warning.click({ trial: true });
    await page.keyboard.press("Enter");
    await expect(warning).toHaveCount(0);
    await expect(stack.nth(1)).toBeFocused();
    await expect(stack).toHaveText(["Third", "Second", "First"]);
    await details.click();
    await page.keyboard.press("Escape");
    await expect(details).toBeFocused();
    await expect(warning).toHaveCount(0);
    await advance.click();
    await expect(stack.first()).toHaveText("Reconnected");
    await advance.click();
    await expect(stack).toHaveText(["Third", "Second", "First"]);
  });
}

test("a recovery behind a dialog replaces the hidden warning without moving dialog focus", async ({ page }) => {
  await mount(page, "shell/banner/loaded-outage", 1024);
  const advance = page.getByRole("button", { name: "Advance" });
  await advance.click();
  await advance.click();
  await page.getByRole("button", { name: "Details" }).click();
  const recover = page.getByRole("button", { name: "Recover" });
  await recover.click();
  await expect(recover).toBeFocused();
  const success = page.locator('[data-slot="toast"]', { hasText: "Reconnected" });
  await expect(success).toBeAttached();
  await expect(success).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(success).toBeVisible();
  await expect(page.getByText("Could not reach Relay, reconnecting")).toHaveCount(0);
  await advance.click();
  await expect(success).toHaveCount(0);
});
