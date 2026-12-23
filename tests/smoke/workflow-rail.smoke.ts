import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, SEEDED_PREFERENCE_WRITE, test } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";

const wrongPointers = (found: Element[]) => found
  .filter(element => getComputedStyle(element).cursor !== (element.matches(":disabled, [aria-disabled=true]") ? "default" : "pointer"))
  .map(element => element.getAttribute("aria-label") ?? element.textContent);

for (const viewport of DESKTOP_VIEWPORTS) {
  test.describe(`workflow sidebar at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport, scenario: "live-lifecycle" });

    test("the collapsed sidebar marks the current workflow independently of keyboard focus", async ({ dashboard, failures, page }) => {
      failures.allow(SEEDED_PREFERENCE_WRITE, "the seeded backend cannot save the chosen workflow");
      await dashboard.open();
      const collapse = page.getByRole("button", { name: "Collapse sidebar" });
      if (await collapse.isVisible()) await collapse.click();
      await expect(page.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
      const lookup = dashboard.workflows.getByRole("button", { name: "Person Lookup" });
      const current = dashboard.workflows.locator('button[aria-current="page"]');
      await expect(current).toHaveAccessibleName("Person Lookup");
      await expect(current).toHaveCSS("content", '""', { pseudo: "before" });
      await dashboard.openWorkflow("Search Smart HR Transactions");
      await page.keyboard.press("Shift+Tab");
      await expect(lookup).toBeFocused();
      await expect(lookup).toHaveCSS("content", "none", { pseudo: "before" });
      await expect(current).toHaveAccessibleName("Search Smart HR Transactions");
      await expect(current).toHaveCSS("content", '""', { pseudo: "before" });
      await expect(current).toHaveCSS("height", "14px", { pseudo: "before" });
    });

    test("everything clickable shows the hand and everything else the arrow", async ({ dashboard, page }) => {
      await dashboard.open();
      const wrong = await page.locator("button, a[href], summary, select, [role=button], [role=tab]").evaluateAll(wrongPointers);
      expect(wrong).toEqual([]);
      await expect(page.locator("body")).toHaveCSS("cursor", "default");
    });
  });
}
