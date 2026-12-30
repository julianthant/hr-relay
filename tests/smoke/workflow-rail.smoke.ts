import { DESKTOP_VIEWPORTS, type DashboardPage } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, SEEDED_PREFERENCE_WRITE, test } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";

const wrongPointers = (found: Element[]) => found
  .filter(element => getComputedStyle(element).cursor !== (element.matches(":disabled, [aria-disabled=true]") ? "default" : "pointer"))
  .map(element => element.getAttribute("aria-label") ?? element.textContent);

const headerButtons = (found: Element[]) => found.map(button => {
  const { x, width } = button.getBoundingClientRect();
  return { x, width, cursor: getComputedStyle(button).cursor };
});

async function checkSelection(dashboard: DashboardPage) {
  const { page } = dashboard;
  const current = dashboard.workflows.locator('button[aria-current="page"]');
  await expect(current).toHaveAccessibleName("Person Lookup");
  await expect(current).toHaveCSS("content", '""', { pseudo: "before" });
  await dashboard.workflows.getByRole("button", { name: "Search Smart HR Transactions", exact: true }).click();
  const lookup = dashboard.workflows.getByRole("button", { name: "Person Lookup", exact: true });
  await page.keyboard.press("Shift+Tab");
  const start = dashboard.workflows.getByRole("button", { name: "Start run: Person Lookup" });
  if (await start.count()) {
    await expect(start).toBeFocused();
    await page.keyboard.press("Shift+Tab");
  }
  await expect(lookup).toHaveCSS("content", "none", { pseudo: "before" });
  await expect(current).toHaveCSS("content", '""', { pseudo: "before" });
  await expect(current).toHaveCSS("height", "14px", { pseudo: "before" });
  await expect(lookup).toBeFocused();
  await expect(current).toHaveAccessibleName("Search Smart HR Transactions");
  await expect(current).toHaveText("Search Smart HR Transactions");
}

async function checkSettingsWithHiddenSidebar(dashboard: DashboardPage) {
  const { page } = dashboard;
  await dashboard.open();
  const collapse = page.getByRole("button", { name: "Collapse sidebar" });
  if (await collapse.isVisible()) await collapse.click();
  const queue = page.locator(".dashboard-queue-column");
  await expect(queue).toHaveCSS("margin-top", "44px");
  const main = await page.locator(".dashboard-workspace > main").boundingBox();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const sections = page.getByRole("navigation", { name: "Settings sections" });
  await expect(sections).toBeVisible();
  for (const part of [page.locator(".settings-takeover"), sections, page.locator(".settings-content")]) {
    await expect.poll(async () => (await part.boundingBox())?.y).toBe(main?.y);
  }
  await page.getByRole("button", { name: "Back to app, Close settings" }).click();
  await expect(queue).toHaveCSS("margin-top", "44px");
}

for (const viewport of DESKTOP_VIEWPORTS) {
  test.describe(`workflow sidebar at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport, scenario: "live-lifecycle" });

    test("hiding the sidebar frees its whole width and reopening preserves selection", async ({ dashboard, failures, page }) => {
      failures.allow(SEEDED_PREFERENCE_WRITE, "the seeded backend cannot save the chosen workflow");
      await dashboard.open();
      const collapse = page.getByRole("button", { name: "Collapse sidebar" });
      if (await collapse.isVisible()) await collapse.click();
      await expect(page.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
      await expect(dashboard.workflows).toBeHidden();
      await expect(page.locator(".workflow-rail-initials")).toHaveCount(0);
      await expect(page.locator(".dashboard-workspace > main")).toHaveCSS("margin-left", "0px");
      await page.getByRole("button", { name: "Expand sidebar" }).click();
      await checkSelection(dashboard);
      await collapse.click();
      await expect(dashboard.workflows).toBeHidden();
    });

    test("Settings starts at the top edge while the sidebar is hidden, and the Queue keeps its row", async ({ dashboard }) => {
      await checkSettingsWithHiddenSidebar(dashboard);
    });

    test("everything clickable shows the hand and everything else the arrow", async ({ dashboard, page }) => {
      await dashboard.open();
      const wrong = await page.locator("button, a[href], summary, select, [role=button], [role=tab]").evaluateAll(wrongPointers);
      expect(wrong).toEqual([]);
      await expect(page.locator("body")).toHaveCSS("cursor", "default");
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      const switches = page.getByRole("switch");
      await expect(switches.first()).toBeAttached();
      expect(await switches.evaluateAll(wrongPointers)).toEqual([]);
    });

    test("the sidebar header is the word Relay in the title face beside three equal icon buttons", async ({ dashboard, page }) => {
      await dashboard.open();
      const expand = page.getByRole("button", { name: "Expand sidebar" });
      if (await expand.isVisible()) await expand.click();
      const header = page.locator(".workspace-rail-header");
      const title = header.getByRole("heading", { name: "Relay", exact: true });
      await expect(title).toBeVisible();
      await expect(title.locator("svg, button, a")).toHaveCount(0);
      expect(await page.evaluate(async () => (await document.fonts.load('600 20px "Relay Title"', "Relay")).length)).toBe(1);
      await expect(title).toHaveCSS("font-family", /^"Relay Title"/u);
      const buttons = await header.getByRole("button").evaluateAll(headerButtons);
      expect(buttons.map(({ width, cursor }) => ({ width, cursor }))).toEqual(Array(3).fill({ width: 28, cursor: "pointer" }));
      expect(buttons.slice(1).map(({ x }, index) => x - buttons[index].x)).toEqual([36, 36]);
    });
  });
}
