import type { Page } from "@playwright/test";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";
import { mount } from "../support/helpers/dashboard/smoke/gallery-mount.js";

const THEMES = ["dark", "light"] as const;

async function openSearch(page: Page, story: string, width = 1440) {
  await mount(page, story, width);
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Search Relay" })).toBeFocused();
}

async function paletteBoxes(page: Page) {
  return page.getByRole("dialog", { name: "Search Relay" }).evaluate(panel => {
    const part = (selector: string) => {
      const element = panel.querySelector(selector);
      if (!element) throw new Error(`Missing ${selector}`);
      return element;
    };
    const box = (element: Element) => {
      const { x, y, width, height, right, bottom } = element.getBoundingClientRect();
      return { x, y, width, height, right, bottom };
    };
    const heading = document.createRange();
    heading.selectNodeContents(part(".search-palette-label"));
    const list = part(".search-palette-list");
    const style = getComputedStyle(list);
    return {
      panel: box(panel),
      header: box(part(".search-palette-field")),
      group: box(part('[data-slot="search-field-group"]')),
      input: box(part("[cmdk-input]")),
      feedback: box(part(".search-palette-feedback")),
      list: box(list),
      listRows: (list.clientHeight - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.paddingBottom)) / 36,
      footer: box(part(".search-palette-chips")),
      headingTop: heading.getBoundingClientRect().top,
      rowHeights: [...panel.querySelectorAll(".search-palette-label, .search-palette-row")].map(row => row.getBoundingClientRect().height),
    };
  });
}

async function glass(page: Page) {
  return page.getByRole("dialog", { name: "Search Relay" }).evaluate(panel => {
    const { backgroundColor, backdropFilter } = getComputedStyle(panel);
    const alpha = /[/,]\s*([\d.]+)\)$/u.exec(backgroundColor.startsWith("rgb(") ? "" : backgroundColor);
    return { alpha: alpha ? Number(alpha[1]) : 1, backdropFilter };
  });
}

async function applyTheme(page: Page, theme: (typeof THEMES)[number]) {
  await page.evaluate(name => {
    for (const element of [document.documentElement, document.body]) element.setAttribute("data-demo-theme", name);
  }, theme);
}

for (const width of [1024, 1440]) {
  test(`the search window has a flush header with the results directly under it at ${width}`, async ({ page }) => {
    await openSearch(page, "shell/search/results", width);
    const { panel, header, group, input, feedback, list, listRows, footer, headingTop, rowHeights } = await paletteBoxes(page);
    expect([group.x - panel.x, panel.right - group.right, group.y - panel.y, group.height]).toEqual([1, 1, 1, 50]);
    expect(input.x - group.x).toBe(16);
    expect(header.bottom - group.bottom).toBe(1);
    expect(feedback.height).toBe(0);
    expect(list.y).toBe(header.bottom);
    expect(headingTop - header.bottom).toBeGreaterThanOrEqual(8);
    expect(headingTop - header.bottom).toBeLessThanOrEqual(12);
    expect(new Set(rowHeights)).toEqual(new Set([36]));
    expect(listRows).toBe(9);
    expect(footer.y).toBe(list.bottom);
    expect(panel.bottom - footer.bottom).toBe(1);
    await expect(page.getByRole("dialog")).toBeInViewport({ ratio: 1 });
  });

  test(`a search notice takes its own space between the header and the results at ${width}`, async ({ page }) => {
    await openSearch(page, "shell/search/sheets-unavailable", width);
    const notice = page.locator(".search-palette-notice");
    await expect(notice).toHaveText("Could not load spreadsheets");
    for (const text of [undefined, "Could not load spreadsheets ".repeat(12)]) {
      if (text !== undefined) await notice.evaluate((node, value) => { node.textContent = value; }, text);
      const { header, feedback, list } = await paletteBoxes(page);
      const box = await notice.boundingBox();
      if (!box) throw new Error("Missing search notice");
      expect(feedback.y).toBe(header.bottom);
      expect(box.y).toBeGreaterThan(header.bottom);
      expect(box.y + box.height).toBeLessThanOrEqual(list.y);
      expect(list.y).toBe(feedback.bottom);
      expect(await notice.evaluate(node => node.scrollHeight <= node.clientHeight && node.scrollWidth <= node.clientWidth)).toBe(true);
    }
    await expect(page.getByRole("dialog")).toBeInViewport({ ratio: 1 });
  });
}

test("the search window type and shortcut hint follow its compact scale without a field pill", async ({ page }) => {
  await openSearch(page, "shell/search/results");
  const panel = page.getByRole("dialog", { name: "Search Relay" });
  const group = panel.locator('[data-slot="search-field-group"]');
  await expect(panel).toHaveCSS("border-top-left-radius", "16px");
  await expect(panel).toHaveCSS("border-top-width", "1px");
  await group.hover();
  await expect(group).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(group).toHaveCSS("border-top-width", "0px");
  await expect(panel.locator('[data-slot="search-field-search-icon"]')).toBeHidden();
  await expect(page.getByRole("combobox")).toHaveCSS("font-size", "16px");
  await expect(panel.locator(".search-palette-label").first()).toHaveCSS("font-size", "13px");
  await expect(panel.locator(".search-palette-row").first()).toHaveCSS("font-size", "14px");
  await expect(panel.locator("kbd")).toHaveCSS("border-top-left-radius", "6px");
});

for (const theme of THEMES) {
  test(`the search window is frosted in the ${theme} theme and solid where glass is unavailable`, async ({ page }) => {
    await openSearch(page, "shell/search/results");
    await applyTheme(page, theme);
    const frosted = await glass(page);
    expect(frosted.backdropFilter).toContain("blur(");
    expect(frosted.alpha).toBeGreaterThan(0.6);
    expect(frosted.alpha).toBeLessThan(0.9);
    const session = await page.context().newCDPSession(page);
    const transparency = (value: string) => session.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-transparency", value }],
    });
    await transparency("reduce");
    expect(await glass(page)).toEqual({ alpha: 1, backdropFilter: "none" });
    await transparency("no-preference");
    expect(await glass(page)).toEqual(frosted);
    const removed = await page.evaluate(() => {
      let count = 0;
      for (const sheet of document.styleSheets) {
        for (let index = sheet.cssRules.length - 1; index >= 0; index -= 1) {
          const rule = sheet.cssRules[index];
          if (!(rule instanceof CSSSupportsRule) || !rule.cssText.includes(".search-palette")) continue;
          sheet.deleteRule(index);
          count += 1;
        }
      }
      return count;
    });
    expect(removed).toBe(1);
    expect(await glass(page)).toEqual({ alpha: 1, backdropFilter: "none" });
  });
}

test("forced colors keep the search window solid with a marked row and filter", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  await openSearch(page, "shell/search/results");
  expect(await glass(page)).toEqual({ alpha: 1, backdropFilter: "none" });
  const fill = (selected: boolean) => page.getByRole("option", { selected }).first().evaluate(row => getComputedStyle(row).backgroundColor);
  expect(await fill(true)).not.toBe(await fill(false));
  await expect(page.getByRole("button", { name: "All", exact: true })).toHaveCSS("text-decoration-line", "underline");
  await expect(page.getByRole("button", { name: "Runs", exact: true })).toHaveCSS("text-decoration-line", "none");
});

test("keyboard focus colours the search divider and still outlines Clear search", async ({ page }) => {
  await openSearch(page, "shell/search/results");
  const header = page.locator(".search-palette-field");
  const divider = () => header.evaluate(node => getComputedStyle(node).borderBottomColor);
  const input = (mode: string) => page.evaluate(value => {
    document.documentElement.dataset.hub = "";
    document.documentElement.dataset.hubInput = value;
  }, mode);
  await input("pointer");
  const quiet = await divider();
  await input("keyboard");
  expect(await divider()).not.toBe(quiet);
  await expect(header.locator('[data-slot="search-field-group"]')).toHaveCSS("outline-style", "none");
  await page.keyboard.type("s");
  await page.keyboard.press("Tab");
  const clear = page.getByRole("button", { name: "Clear search" });
  await expect(clear).toBeFocused();
  await expect(clear).toHaveCSS("outline-style", "solid");
  expect(await divider()).toBe(quiet);
});
