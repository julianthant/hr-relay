import { storyOf } from "../support/helpers/dashboard/smoke/story-catalogue.js";
import { CATALOGUE } from "../support/helpers/dashboard/smoke/stories/catalogue.js";
import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

function defineSpreadsheetKeyboardTests() {
  for (const story of ["spreadsheet-menu", "long-name-menu"]) {
    test(`spreadsheet ${story} supports keyboard search, selection and dismissal`, async ({ mount, page }) => {
      await mount(`run-dialog/reference/${story}`);
      await storyOf(CATALOGUE, `run-dialog/reference/${story}`).play?.(page);
      const trigger = page.getByRole("button", { name: /Add spreadsheet|Change spreadsheet/u }).first();
      await trigger.click();
      await expect(page.getByRole("searchbox", { name: "Find a spreadsheet" })).toHaveCount(0);
      await trigger.focus();
      await page.keyboard.press("Enter");
      const input = page.getByRole("searchbox", { name: "Find a spreadsheet" });
      await expect(input).toBeFocused();
      await input.fill("Roster");
      await expect(page.getByRole("menuitem").first()).toContainText("Roster");
      await page.keyboard.press("ArrowDown");
      await expect(page.getByRole("menuitem").first()).toBeFocused();
      await page.keyboard.press("ArrowUp");
      await expect(input).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(input).toHaveCount(0);
      await expect(page.getByRole("dialog", { name: "Start run", exact: true })).toBeVisible();
      await expect(trigger).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(input).toHaveValue("");
      await input.fill("Roster");
      await page.keyboard.press("ArrowDown");
      await expect(page.getByRole("menuitem").first()).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(input).toHaveCount(0);
      await expect(page.getByRole("dialog", { name: "Start run", exact: true })).toBeVisible();
      await expect(trigger).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(input).toHaveValue("");
      await input.fill("Roster");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await expect(input).toHaveCount(0);
      await expect(page.getByRole("button", { name: /Remove Roster/u })).toBeVisible();
    });
  }
}

for (const viewport of DESKTOP_VIEWPORTS) {
  test.describe(`${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test("search opens, filters, announces arrow selection and restores focus", async ({ mount, page }) => {
      await mount("shell/search/results");
      const trigger = page.getByRole("button", { name: "Search", exact: true });
      await trigger.focus();
      await page.keyboard.press("Enter");
      const input = page.getByRole("combobox", { name: "Search Relay" });
      await expect(input).toBeFocused();
      const selected = async () => page.locator(`[id="${await input.getAttribute("aria-activedescendant")}"]`);
      await expect(await selected()).toBeVisible();
      const first = await input.getAttribute("aria-activedescendant");
      await page.keyboard.press("ArrowDown");
      await expect(input).not.toHaveAttribute("aria-activedescendant", first!);
      await expect(await selected()).toHaveAttribute("aria-selected", "true");
      await expect(await selected()).toBeInViewport();
      await input.fill("zzzz");
      await expect(page.getByText("No matches", { exact: true })).toBeVisible();
      await expect(input).not.toHaveAttribute("aria-activedescendant");
      await page.keyboard.press("Escape");
      await expect(input).toHaveValue("");
      await page.keyboard.press("Escape");
      await expect(trigger).toBeFocused();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await page.keyboard.press("Enter");
      await expect(input).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await trigger.click();
      await expect(input).toBeFocused();
      await page.locator(".search-palette-scrim").click({ position: { x: 10, y: 10 } });
      await expect(trigger).toBeFocused();
      await expect(page.getByRole("dialog")).toHaveCount(0);
    });

    defineSpreadsheetKeyboardTests();
  });
}
