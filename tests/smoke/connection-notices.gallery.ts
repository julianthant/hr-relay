import type { Locator } from "@playwright/test";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";
import { mount } from "../support/helpers/dashboard/smoke/gallery-mount.js";

async function expectReadable(card: Locator) {
  await expect(card).toBeVisible();
  await expect(card).toHaveCSS("opacity", "1");
  await expect(card.locator('[data-slot="toast-content"]')).toHaveCSS("opacity", "1");
  await expect(card).toBeInViewport({ ratio: 1 });
}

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

  for (const action of ["dismiss Second", "recover"] as const) {
    test(`a full stack keeps keyboard focus on a readable card after ${action} at ${width}`, async ({ page }) => {
      await mount(page, "shell/banner/loaded-outage", width);
      const advance = page.getByRole("button", { name: "Advance" });
      const card = (title: string) => page.locator('[data-slot="toast"]', { hasText: title });
      await advance.click();
      await advance.click();
      await page.keyboard.press("F6");
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      await expect(card("Second")).toBeFocused();
      if (action === "dismiss Second") {
        await page.keyboard.press("Enter");
        await expect(card("Second")).toHaveCount(0);
        await expect(card("Third")).toBeFocused();
        await expectReadable(card("Third"));
        await expectReadable(card("Could not reach Relay"));
      } else {
        await page.keyboard.press("Tab");
        await expect(card("Could not reach Relay")).toBeFocused();
        await advance.dispatchEvent("click");
        await expect(card("Could not reach Relay")).toHaveCount(0);
        await expect(card("Second")).toBeFocused();
        await expectReadable(card("Second"));
        await expectReadable(card("Reconnected"));
      }
    });
  }

  test(`a dialog leaves a new result visible without an outage at ${width}`, async ({ page }) => {
    await mount(page, "shell/banner/loaded-outage", width);
    await page.getByRole("button", { name: "Details" }).click();
    const notify = page.getByRole("button", { name: "Notify" });
    await notify.click();
    await expectReadable(page.locator('[data-slot="toast"]', { hasText: "Report ready" }));
    await expect(notify).toBeFocused();
  });

  test(`a recovery behind a dialog leaves other feedback visible and focus inside at ${width}`, async ({ page }) => {
    await mount(page, "shell/banner/loaded-outage", width);
    const advance = page.getByRole("button", { name: "Advance" });
    await advance.click();
    await advance.click();
    await page.getByRole("button", { name: "Details" }).click();
    const result = page.locator('[data-slot="toast"]', { hasText: "Report ready" });
    const notify = page.getByRole("button", { name: "Notify" });
    await notify.click();
    await expect(notify).toBeFocused();
    await expectReadable(result);
    await expect(page.getByText("Could not reach Relay, reconnecting")).toBeHidden();
    const recover = page.getByRole("button", { name: "Recover" });
    await recover.click();
    await expect(recover).toBeFocused();
    const success = page.locator('[data-slot="toast"]', { hasText: "Reconnected" });
    await expect(success).toBeAttached();
    await expect(success).toBeHidden();
    await expectReadable(result);
    await expect(recover).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(success).toBeVisible();
    await expect(page.getByText("Could not reach Relay, reconnecting")).toHaveCount(0);
    await advance.click();
    await expect(success).toHaveCount(0);
  });
}
