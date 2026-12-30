import type { Page } from "@playwright/test";
import { buttonColors } from "../support/helpers/dashboard/smoke/control-rules.js";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

const FOCUSED_HAIRLINE = "rgb(157, 196, 255)";
const QUIET_HAIRLINE = "rgb(51, 51, 57)";

async function openSearch(page: Page) {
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
      const { x, y, height, right, bottom } = element.getBoundingClientRect();
      return { x, y, height, right, bottom };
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

async function removeGlassSupport(page: Page) {
  return page.evaluate(() => {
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
}

async function coverPage(page: Page, color: string) {
  await page.locator(".search-palette-scrim").evaluate((scrim, background) => {
    document.querySelector("#capture-behind-search")?.remove();
    const capture = document.createElement("div");
    capture.id = "capture-behind-search";
    Object.assign(capture.style, { position: "fixed", inset: "0", zIndex: getComputedStyle(scrim).zIndex, background });
    scrim.before(capture);
  }, color);
}

async function startShortcutContrast(page: Page) {
  const shortcut = page.getByRole("option", { name: "Start a run" }).locator("kbd");
  const text = await shortcut.evaluate(node => getComputedStyle(node).color);
  const frame = (await shortcut.screenshot({ animations: "disabled" })).toString("base64");
  const colors = await page.evaluateHandle(buttonColors);
  try {
    return await colors.evaluate(async ({ rgba, contrast }, painted) => {
      const image = new Image();
      image.src = `data:image/png;base64,${painted.frame}`;
      await image.decode();
      const context = new OffscreenCanvas(image.width, image.height).getContext("2d");
      if (context === null) throw new Error("the gallery page cannot read the shortcut frame");
      context.drawImage(image, 0, 0);
      const fill = context.getImageData(3, Math.floor(image.height / 2), 1, 1).data;
      return contrast(rgba(painted.text), [...fill]);
    }, { frame, text });
  } finally {
    await colors.dispose();
  }
}

for (const width of [1024, 1440]) {
  test(`Quick actions sit directly under the flush search field at ${width}`, async ({ mount, page }) => {
    await page.setViewportSize({ width, height: 720 });
    await mount("shell/search/results");
    await openSearch(page);
    await expect(page.locator(".search-palette-label").first()).toHaveText("Quick actions");
    const { panel, header, group, input, feedback, list, listRows, footer, headingTop, rowHeights } = await paletteBoxes(page);
    expect([group.x - panel.x, panel.right - group.right, group.y - panel.y, group.height]).toEqual([1, 1, 1, 50]);
    expect(input.x - group.x).toBe(16);
    expect(header.bottom).toBe(group.bottom);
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

  test(`a search notice takes its own space above the results at ${width}`, async ({ mount, page }) => {
    await page.setViewportSize({ width, height: 720 });
    await mount("shell/search/sheets-unavailable");
    await openSearch(page);
    const notice = page.locator(".search-palette-notice");
    await expect(notice).toHaveText("Could not load spreadsheets");
    for (const text of ["Could not load spreadsheets", "Could not load spreadsheets ".repeat(12)]) {
      await notice.evaluate((node, value) => { node.textContent = value; }, text);
      const { header, feedback, list } = await paletteBoxes(page);
      const box = await notice.boundingBox();
      if (!box) throw new Error("Missing search notice");
      expect(feedback.y).toBe(header.bottom);
      expect(box.y).toBeGreaterThan(header.bottom);
      expect(box.y + box.height).toBeLessThanOrEqual(list.y);
      expect(list.y).toBe(feedback.bottom);
    }
    await expect(page.getByRole("dialog")).toBeInViewport({ ratio: 1 });
  });
}

test("the search window uses its compact type without a field pill or magnifier", async ({ mount, page }) => {
  await mount("shell/search/results");
  await openSearch(page);
  const panel = page.getByRole("dialog", { name: "Search Relay" });
  const group = panel.locator('[data-slot="search-field-group"]');
  await expect(panel).toHaveCSS("border-top-left-radius", "16px");
  await expect(group).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(group).toHaveCSS("border-top-left-radius", "0px");
  await expect(panel.locator('[data-slot="search-field-search-icon"]')).toBeHidden();
  await expect(page.getByRole("combobox")).toHaveCSS("font-size", "16px");
  await expect(panel.locator(".search-palette-label").first()).toHaveCSS("font-size", "13px");
  await expect(panel.locator(".search-palette-row").first()).toHaveCSS("font-size", "14px");
  await expect(panel.locator("kbd")).toHaveCSS("border-top-left-radius", "6px");
});

for (const theme of ["dark", "light"]) {
  test(`the search window is glass in the ${theme} theme and solid where glass is unavailable`, async ({ mount, page }) => {
    await mount("shell/search/results");
    await openSearch(page);
    await page.evaluate(name => {
      for (const element of [document.documentElement, document.body]) element.setAttribute("data-demo-theme", name);
    }, theme);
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
    expect(await removeGlassSupport(page)).toBe(1);
    expect(await glass(page)).toEqual({ alpha: 1, backdropFilter: "none" });
  });
}

for (const theme of ["dark", "light"]) {
  test(`the Start a run shortcut stays readable over bright and dark captures in the ${theme} theme`, async ({ mount, page }) => {
    await mount("shell/search/results");
    await openSearch(page);
    await page.evaluate(name => {
      for (const element of [document.documentElement, document.body]) element.setAttribute("data-demo-theme", name);
    }, theme);
    const start = page.getByRole("option", { name: "Start a run" });
    const session = await page.context().newCDPSession(page);
    for (const transparency of ["no-preference", "reduce"]) {
      await session.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value: transparency }] });
      for (const capture of ["white", "black"]) {
        await coverPage(page, capture);
        for (const [key, selected] of [["Home", "true"], ["ArrowDown", "false"]] as const) {
          await page.keyboard.press(key);
          await expect(start).toHaveAttribute("aria-selected", selected);
          const state = `selected ${selected} over ${capture} with transparency ${transparency}`;
          expect.soft(await startShortcutContrast(page), state).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });
}

test("forced colors keep the search window solid with a marked field, row and filter", async ({ mount, page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  await mount("shell/search/results");
  await openSearch(page);
  expect(await glass(page)).toEqual({ alpha: 1, backdropFilter: "none" });
  const fill = (selected: boolean) => page.getByRole("option", { selected }).first().evaluate(row => getComputedStyle(row).backgroundColor);
  expect(await fill(true)).not.toBe(await fill(false));
  const all = page.getByRole("button", { name: "All", exact: true });
  const runs = page.getByRole("button", { name: "Runs", exact: true });
  await expect(all).toHaveCSS("text-decoration-line", "underline");
  await expect(runs).toHaveCSS("text-decoration-line", "none");
  const group = page.locator('.search-palette-field [data-slot="search-field-group"]');
  const hairline = () => group.evaluate(node => getComputedStyle(node).borderBottomColor);
  const system = (name: string) => page.evaluate(color => {
    const probe = document.body.appendChild(document.createElement("i"));
    probe.style.color = color;
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  }, name);
  await expect.poll(hairline).toBe(await system("Highlight"));
  await all.focus();
  await expect.poll(hairline).not.toBe(await system("Highlight"));
  await runs.click();
  await page.keyboard.press("Home");
  const selected = page.getByRole("option", { selected: true });
  const text = await system("HighlightText");
  await expect(selected.locator(".search-palette-row-label")).toHaveCSS("color", text);
  await expect(selected.locator(".search-palette-row-tag")).toHaveCSS("color", text);
  await all.click();
  await page.keyboard.press("Home");
  const shortcut = page.getByRole("option", { name: "Start a run" }).locator("kbd");
  await expect(shortcut).toHaveCSS("color", text);
  expect(await startShortcutContrast(page)).toBeGreaterThanOrEqual(4.5);
  await page.keyboard.press("ArrowDown");
  await expect(shortcut).toHaveCSS("color", await system("CanvasText"));
  expect(await startShortcutContrast(page)).toBeGreaterThanOrEqual(4.5);
});

test("the header hairline shows field focus and Clear search keeps its own ring", async ({ mount, page }) => {
  await mount("shell/search/results");
  await openSearch(page);
  const group = page.locator('.search-palette-field [data-slot="search-field-group"]');
  await expect(group).toHaveCSS("border-top-width", "0px");
  await expect(group).toHaveCSS("border-bottom-width", "1px");
  await expect(group).toHaveCSS("border-bottom-color", FOCUSED_HAIRLINE);
  await page.getByRole("button", { name: "All", exact: true }).focus();
  await expect(group).toHaveCSS("border-bottom-color", QUIET_HAIRLINE);
  await page.getByRole("combobox", { name: "Search Relay" }).focus();
  await page.evaluate(() => { document.documentElement.dataset.hub = ""; });
  await page.keyboard.type("s");
  await page.keyboard.press("Tab");
  const clear = page.getByRole("button", { name: "Clear search" });
  await expect(clear).toBeFocused();
  await expect(clear).toHaveCSS("outline-style", "solid");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("combobox", { name: "Search Relay" })).toBeFocused();
  await expect(page.getByRole("combobox", { name: "Search Relay" })).toHaveValue("");
});
