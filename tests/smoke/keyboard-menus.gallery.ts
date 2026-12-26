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

function defineWorksheetKeyboardTests() {
  for (const { story, dialogName, query } of [
    { story: "chosen", dialogName: "Start run", query: "First" },
    { story: "two-rerun", dialogName: "Rerun", query: "Archive" },
  ]) {
    test(`worksheet ${story} dismisses populated search with one Escape and retains the draft`, async ({ mount, page }) => {
      await mount(`run-dialog/reference/${story}`);
      await storyOf(CATALOGUE, `run-dialog/reference/${story}`).play?.(page);
      const dialog = page.getByRole("dialog", { name: dialogName, exact: true });
      const trigger = dialog.getByRole("button", { name: /^Roster worksheets,/u });
      const selection = await trigger.getAttribute("aria-label");
      await trigger.focus();
      await page.keyboard.press("Enter");
      const input = page.getByRole("searchbox", { name: "Find a worksheet" });
      await expect(input).toBeFocused();
      const checked = page.getByRole("menuitemcheckbox", { checked: true });
      const selected = await checked.allTextContents();
      expect(selected.length).toBeGreaterThan(0);
      await input.fill(query);
      await expect(input).toHaveValue(query);
      await expect(page.getByRole("menuitemcheckbox").first()).toContainText(query);
      await page.keyboard.press("Escape");
      await expect(input).toHaveCount(0);
      await expect(dialog).toBeVisible();
      await expect(trigger).toBeFocused();
      expect(await trigger.getAttribute("aria-label")).toBe(selection);
      await page.keyboard.press("Enter");
      await expect(input).toHaveValue("");
      expect(await checked.allTextContents()).toEqual(selected);
      await page.keyboard.press("ArrowDown");
      await expect(page.getByRole("menuitemcheckbox").first()).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(input).toHaveCount(0);
      await expect(dialog).toBeVisible();
      await expect(trigger).toBeFocused();
    });
  }
}

function defineShortcutDialogTests() {
  test("a command with two keys changes and removes them with the keyboard alone", async ({ mount, page }) => {
    await mount("settings/section/keyboard");
    const pencil = page.getByRole("button", { name: "Edit Next run shortcut", exact: true });
    const first = page.getByRole("textbox", { name: "Next run shortcut 1", exact: true });
    const second = page.getByRole("textbox", { name: "Next run shortcut 2", exact: true });
    await pencil.focus();
    await page.keyboard.press("Enter");
    await expect(first).toBeFocused();
    await page.keyboard.press("x");
    await expect(first).toHaveValue("x");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(second).toBeFocused();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(second).toBeFocused();
    await expect(second).toHaveValue("");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(pencil).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(first).toHaveValue("j");
    await expect(second).toHaveValue("↓");
  });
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
    defineWorksheetKeyboardTests();
    defineShortcutDialogTests();
  });
}

test("long options and hover labels stay inside the window without moving the trigger", async ({ mount, page }) => {
  await page.setViewportSize({ width: 512, height: 720 });
  await mount("probe/options/long");
  await page.getByRole("combobox").hover();
  await expect(page.getByRole("tooltip")).toHaveText("OperationsAndAdministration".repeat(6));
  await page.mouse.move(0, 0);
  for (const control of [page.getByRole("combobox"), page.getByRole("button", { name: "All Team" })]) {
    const before = await control.boundingBox();
    await control.press("Enter");
    const menu = page.locator(".ds-menu-surface[data-open]");
    const option = menu.getByText(/^OperationsAndAdministration/u);
    await expect(menu).toBeVisible();
    await expect(menu).toBeInViewport({ ratio: 1 });
    expect(await menu.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await option.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await control.boundingBox()).toEqual(before);
    await page.keyboard.press("Escape");
    await expect(control).toBeFocused();
  }
  await page.getByRole("button", { name: /^OperationsAndAdministration/u }).hover();
  const label = page.locator(".ds-tooltip");
  await expect(label).toBeVisible();
  expect(await label.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
});

test("Tab reveals clipped picker values and Escape keeps the trigger focused", async ({ mount, page }) => {
  await mount("probe/options/long");
  const label = "OperationsAndAdministration".repeat(6);
  const team = page.getByRole("button", { name: "All Team" });
  await team.click();
  await page.getByRole("menuitemradio", { name: label }).click();
  await page.getByRole("button", { name: "Edit group" }).focus();
  for (const control of [page.getByRole("button", { name: `${label} Team` }), page.getByRole("combobox")]) {
    await page.keyboard.press("Shift+Tab");
    await expect(control).toBeFocused();
    await expect(page.getByRole("tooltip")).toHaveText(label);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await expect(control).toBeFocused();
    await expect(control).toHaveAttribute("aria-expanded", "false");
  }
});

for (const name of ["Save", "Apply"]) {
  test(name === "Save" ? "a pending text action keeps its width and accessible name" : "a pending icon action keeps focus and submits once", async ({ mount, page }) => {
    await mount("probe/options/long");
    const save = page.getByRole("button", { name });
    const before = await save.boundingBox();
    await save.press("Enter");
    await expect(save).toBeDisabled();
    await expect(save).toHaveAttribute("aria-busy", "true");
    expect(await save.boundingBox()).toEqual(before);
    await expect(save).toBeFocused();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Space");
    await save.dispatchEvent("click");
    if (!before) throw new Error("Missing button");
    await page.mouse.click(before.x + before.width / 2, before.y + before.height / 2);
    await expect(save).toBeFocused();
    await page.locator("form").dispatchEvent("reset");
    await expect(save).toBeFocused();
    await expect(save).toBeEnabled();
    await expect(page.locator("form").getByRole("status")).toHaveText("Saved 1");
  });
}

test("a short dialog leaves room for the whole list of options", async ({ mount, page }) => {
  await mount("probe/options/long");
  await page.getByRole("button", { name: "Edit group" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit group" });
  const trigger = dialog.getByRole("combobox");
  const before = await dialog.boundingBox();
  await trigger.press("Enter");
  await expect(dialog.getByRole("option", { name: "All" })).toBeInViewport({ ratio: 1 });
  expect(await dialog.boundingBox()).toEqual(before);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});
