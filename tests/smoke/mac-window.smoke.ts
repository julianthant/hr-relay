import type { Page } from "@playwright/test";
import type { DashboardPage } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, test } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Relay/1.0.0 Chrome/140.0.0.0 Electron/38.0.0 Safari/537.36";

test.use({ scenario: "live-lifecycle", userAgent: MAC });

const control = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

async function openHidden({ page, dashboard, address }: { page: Page; dashboard: DashboardPage; address: string }) {
  await page.goto(address);
  const collapse = control(page, "Collapse sidebar");
  const expand = control(page, "Expand sidebar");
  await expect(collapse.or(expand)).toBeVisible();
  if (await collapse.isVisible()) await collapse.click();
  await expect(expand).toBeVisible();
  await expect(dashboard.sidebar).toBeHidden();
  return expand;
}

async function floatSidebar(page: Page, name: string) {
  await page.mouse.move(700, 400);
  await page.mouse.move(2, 400);
  await expect(page.locator(".window-sidebar[data-peek]")).toHaveCount(1);
  await expect(control(page, name)).toBeInViewport({ ratio: 1 });
  return control(page, name);
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 1024, height: 720 }]) {
  test.describe(`Mac window at ${String(viewport.width)}x${String(viewport.height)}`, () => {
    test.use({ viewport });

    test("what the floating sidebar opened gives the focus back to the visible sidebar button", async ({ dashboard, page, seeded }) => {
      const expand = await openHidden({ page, dashboard, address: `${seeded.baseUrl}/?day=${seeded.day}` });

      await (await floatSidebar(page, "Settings")).click();
      await expect(page.getByRole("navigation", { name: "Settings sections" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dashboard.queue).toBeVisible();
      await expect(expand).toBeFocused();

      await (await floatSidebar(page, "Search")).click();
      await expect(page.getByRole("combobox", { name: "Search Relay" })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(expand).toBeFocused();

      await (await floatSidebar(page, "Sessions console")).click();
      await expect(page.locator("#sessions-console")).toBeFocused();
      await control(page, "Close Sessions").click();
      await expect(expand).toBeFocused();
    });

    test("the window edge opens and closes the sidebar from the keyboard", async ({ dashboard, page, seeded }) => {
      const expand = await openHidden({ page, dashboard, address: `${seeded.baseUrl}/?day=${seeded.day}` });
      const edge = control(page, "Show sidebar");
      await page.mouse.move(700, 400);
      await edge.focus();
      await expect(dashboard.sidebar).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dashboard.sidebar).toBeHidden();
      await page.keyboard.press("Enter");
      await expect(dashboard.sidebar).toBeVisible();
      await expect(edge).toHaveAttribute("aria-expanded", "true");
      await page.keyboard.press("Tab");
      await expect(dashboard.sidebar.locator(":focus")).toHaveCount(1);
      await page.keyboard.press("Escape");
      await expect(dashboard.sidebar).toBeHidden();
      await expect(expand).toBeFocused();
    });

    test("the skip link stands beside the window buttons", async ({ dashboard, page, seeded }) => {
      await openHidden({ page, dashboard, address: `${seeded.baseUrl}/?day=${seeded.day}` });
      await page.locator("[data-mac-window]").evaluate(root => { (root as HTMLElement).style.setProperty("--window-lights", "90px"); });
      const skip = page.getByRole("link", { name: "Skip to content" });
      await skip.focus();
      expect((await skip.boundingBox())?.x).toBe(90);
    });
  });
}
