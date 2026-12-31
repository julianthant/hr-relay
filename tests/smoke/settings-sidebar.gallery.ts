import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";
import { mount } from "../support/helpers/dashboard/smoke/gallery-mount.js";

const CLOSE = "Back to app, Close settings";

async function sidebarBoxes(page: Page) {
  return page.getByRole("navigation", { name: "Settings sections" }).evaluate(nav => {
    const box = (element: Element | null | undefined) => {
      if (!element) throw new Error("Missing Settings sidebar part");
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height, right: x + width, bottom: y + height };
    };
    const groups = [...nav.querySelectorAll(".settings-nav-group")];
    const rows = [...nav.querySelectorAll(".settings-nav-group a")];
    return {
      nav: box(nav),
      header: box(nav.querySelector("header")),
      back: box(nav.querySelector("header button")),
      search: box(nav.querySelector('[data-slot="search-field-group"]')),
      searchIcon: box(nav.querySelector('[data-slot="search-field-search-icon"]')),
      searchInput: box(nav.querySelector('[data-slot="search-field-input"]')),
      content: box(document.querySelector(".settings-content")),
      headings: groups.map(group => box(group.querySelector("span"))),
      headingInsets: groups.map(group => Number.parseFloat(getComputedStyle(group.querySelector("span") ?? group).paddingLeft)),
      groups: groups.map(box),
      groupRows: groups.map(group => [...group.querySelectorAll("a")].map(box)),
      rows: rows.map(box),
      arrow: box(nav.querySelector("header button svg")),
      icons: rows.map(row => box(row.querySelector("svg"))),
      labels: [nav.querySelector("header button .truncate"), ...rows.map(row => row.querySelector(".truncate"))].map(box),
    };
  });
}

const center = ({ y, height }: { y: number; height: number }) => y + height / 2;

const HOVER_STYLES = ["background-color", "background-image", "color", "outline-style", "border-top-width", "border-top-color", "box-shadow",
  "opacity", "filter", "transform", "text-decoration-line"];

function hoverStyles(control: Locator) {
  return control.evaluate((element, names) => {
    const style = getComputedStyle(element);
    return names.map(name => [name, style.getPropertyValue(name)]);
  }, HOVER_STYLES);
}

function searchLook(pill: Locator) {
  return pill.evaluate((group, names) => {
    const part = (slot: string) => {
      const element = group.querySelector(`[data-slot="${slot}"]`);
      if (!element) throw new Error(`Missing ${slot}`);
      return element;
    };
    const look = (element: Element, pseudo?: string) => {
      const style = getComputedStyle(element, pseudo);
      return Object.fromEntries(names.map(name => [name, style.getPropertyValue(name)]));
    };
    const box = (element: Element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return [x, y, width, height];
    };
    const icon = part("search-field-search-icon");
    const input = part("search-field-input");
    return {
      pill: look(group), icon: look(icon), input: look(input), placeholder: look(input, "::placeholder"),
      boxes: [group, icon, input].map(box),
    };
  }, HOVER_STYLES);
}

function themeColor(page: Page, token: string) {
  return page.locator(".settings-takeover").evaluate((frame, name) => {
    const probe = frame.appendChild(document.createElement("i"));
    probe.style.color = `var(${name})`;
    const { color } = getComputedStyle(probe);
    probe.remove();
    return color;
  }, token);
}

for (const { width, sidebar } of [{ width: 1024, sidebar: 232 }, { width: 1440, sidebar: 280 }]) {
  test(`the Settings sidebar keeps its measured rows and insets at ${width}`, { tag: "@settings" }, async ({ page }) => {
    await mount(page, "settings/load/loading", width);
    const boxes = await sidebarBoxes(page);
    const { nav, header, search } = boxes;
    expect(nav.width).toBe(sidebar);
    expect([header.y - nav.y, header.height]).toEqual([0, 52]);
    expect([search.x - nav.x, search.height, search.y - nav.y]).toEqual([8, 32, 52]);
    expect(nav.right - search.right).toBe(9);
    expect(boxes.content.x).toBe(nav.right);
    expect(boxes.headings[0].y - search.bottom).toBe(16);
    expect(boxes.headings.map((heading, index) => heading.x - nav.x + boxes.headingInsets[index])).toEqual(boxes.headings.map(() => 16));
    expect(boxes.groups.slice(1).map((group, index) => group.y - boxes.groups[index].bottom)).toEqual([21, 21]);
    expect(boxes.groupRows.map((rows, index) => rows[0].y - boxes.headings[index].bottom)).toEqual([9, 9, 9]);
    expect(boxes.groupRows.map((rows, index) => center(rows[0]) - center(boxes.headings[index]))).toEqual([34, 34, 34]);
    expect(boxes.headings.slice(1).map((heading, index) => center(heading) - center(boxes.groupRows[index].at(-1) ?? heading))).toEqual([46, 46]);
    for (const rows of boxes.groupRows) expect(rows.slice(1).map((row, index) => row.y - rows[index].y)).toEqual(rows.slice(1).map(() => 31));
    expect([boxes.back.x - nav.x, boxes.back.y - nav.y, boxes.back.height]).toEqual([8, 10, 32]);
    expect(search.y - boxes.back.bottom).toBe(boxes.back.y - nav.y);
    for (const row of boxes.rows) expect([row.x - nav.x, row.height]).toEqual([8, 30]);
    expect([boxes.arrow.x + boxes.arrow.width / 2 - nav.x, boxes.arrow.y + boxes.arrow.height / 2 - nav.y]).toEqual([20, 26]);
    expect([boxes.searchIcon.x + boxes.searchIcon.width / 2 - nav.x, boxes.searchInput.x - nav.x]).toEqual([24, 40]);
    for (const icon of boxes.icons) expect([icon.x - nav.x, icon.width, icon.height]).toEqual([16, 16, 16]);
    for (const label of boxes.labels) expect(label.x - nav.x).toBe(40);
  });

  test(`Settings search results line up with the sidebar rows at ${width}`, { tag: "@settings" }, async ({ page }) => {
    await mount(page, "settings/search/results", width);
    await expect(page.locator('[data-settings-path="preferences.notifications.failures"]')).toBeVisible();
    await page.getByRole("searchbox", { name: "Search settings" }).fill("browser");
    const results = page.locator(".settings-search-result");
    await expect(results.first()).toBeVisible();
    const nav = page.getByRole("navigation", { name: "Settings sections" });
    const left = (await nav.boundingBox())?.x ?? Number.NaN;
    expect((await results.first().boundingBox())?.x).toBe(left + 8);
    expect((await results.first().locator("svg").boundingBox())?.x).toBe(left + 16);
    expect(await nav.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  });

  test(`the Mac title row meets the Settings sidebar edge at ${width}`, { tag: "@settings" }, async ({ page }) => {
    await mount(page, "settings/load/loading", width);
    const nav = page.getByRole("navigation", { name: "Settings sections" });
    await expect(nav).toBeVisible();
    await page.evaluate(() => document.body.setAttribute("data-mac-window", ""));
    const edge = await page.locator(".settings-takeover").evaluate(frame => Number.parseFloat(getComputedStyle(frame, "::before").left));
    expect(edge).toBe(sidebar - 1);
    expect((await nav.boundingBox())?.width).toBe(sidebar);
  });
}

test("the Settings sidebar type is regular, its search is an outlined pill and its edge is a hairline", { tag: "@settings" }, async ({ page }) => {
  await mount(page, "settings/load/loading", 1440);
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  await expect(nav).toHaveCSS("border-right-width", "1px");
  for (const text of [nav.locator(".settings-nav-group > span").first(), nav.getByRole("link", { name: "Account" }), page.getByRole("button", { name: CLOSE })]) {
    await expect(text).toHaveCSS("font-size", "14px");
    await expect(text).toHaveCSS("font-weight", "400");
  }
  const pill = nav.locator('[data-slot="search-field-group"]');
  await expect(pill).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(pill).toHaveCSS("border-top-width", "1px");
  await expect(nav.getByRole("link", { name: "General" })).toHaveCSS("border-top-left-radius", "8px");
});

test("Tab enters the Settings sidebar at Back to app, then Search, then the first section", { tag: "@settings" }, async ({ page }) => {
  await mount(page, "settings/load/loading", 1024);
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toHaveCount(1);
  await expect(page.getByRole("region", { name: "Settings", exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: CLOSE, exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("searchbox", { name: "Search settings" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "General", exact: true })).toBeFocused();
});

test("Back to app looks the same under the pointer while the sections keep their hover fill", { tag: "@settings" }, async ({ page }) => {
  await mount(page, "settings/load/loading", 1440);
  const back = page.getByRole("button", { name: CLOSE, exact: true });
  const account = page.getByRole("link", { name: "Account", exact: true });
  const [backAtRest, accountAtRest] = [await hoverStyles(back), await hoverStyles(account)];
  expect(Object.fromEntries(backAtRest)).toMatchObject({ "background-color": "rgba(0, 0, 0, 0)", "outline-style": "none", "box-shadow": "none" });
  await back.hover();
  expect(await back.evaluate(button => button.matches(":hover"))).toBe(true);
  expect(await hoverStyles(back)).toEqual(backAtRest);
  await expect(back).toHaveCSS("cursor", "pointer");
  await account.hover();
  expect(await hoverStyles(account)).not.toEqual(accountAtRest);
});

test("Back to app shows a focus ring for the keyboard without a fill", { tag: "@settings" }, async ({ page }) => {
  await mount(page, "settings/load/loading", 1440);
  const back = page.getByRole("button", { name: CLOSE, exact: true });
  await expect(page.getByRole("region", { name: "Settings", exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(back).toBeFocused();
  await expect(back).toHaveCSS("outline-style", "solid");
  await expect(back).toHaveCSS("outline-width", "2px");
  await back.hover();
  await expect(back).toHaveCSS("outline-style", "solid");
  await expect(back).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
});

test("the Settings search looks the same under the pointer", { tag: "@settings" }, async ({ page }) => {
  await mount(page, "settings/load/loading", 1440);
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  const pill = nav.locator('[data-slot="search-field-group"]');
  const atRest = await searchLook(pill);
  expect(atRest.pill).toMatchObject({ "background-color": "rgba(0, 0, 0, 0)", "border-top-width": "1px", "box-shadow": "none" });
  expect(atRest.pill["border-top-color"]).toBe(await themeColor(page, "--ui-stroke-control"));
  await pill.hover();
  expect(await pill.evaluate(group => group.matches(":hover"))).toBe(true);
  expect(await searchLook(pill)).toEqual(atRest);
});

test("the Settings search keeps its blue focus edge, typing and clear control under the pointer", { tag: "@settings" }, async ({ page }) => {
  await mount(page, "settings/load/loading", 1440);
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  const pill = nav.locator('[data-slot="search-field-group"]');
  const field = page.getByRole("searchbox", { name: "Search settings" });
  await expect(page.getByRole("region", { name: "Settings", exact: true })).toBeFocused();
  await pill.hover();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(field).toBeFocused();
  await expect(pill).toHaveCSS("border-top-color", await themeColor(page, "--ui-info"));
  await expect(pill).toHaveCSS("outline-style", "none");
  await expect(pill).toHaveCSS("box-shadow", "none");
  await expect(pill).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await page.keyboard.type("keyboard");
  await expect(nav.locator(".settings-search-result").first()).toContainText("Keyboard");
  const clear = nav.getByRole("button", { name: "Clear search" });
  await clear.hover();
  await expect(clear).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await clear.click();
  await expect(field).toHaveValue("");
  await expect(field).toBeFocused();
  await expect(clear).toBeHidden();
  await expect(nav.locator(".settings-nav-group")).toHaveCount(3);
});

test("a short Settings sidebar scrolls to its last section", { tag: "@settings" }, async ({ page }) => {
  await mount(page, "settings/load/loading", 1024);
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  const last = nav.getByRole("link", { name: "Keyboard", exact: true });
  await expect(last).toBeInViewport({ ratio: 1 });
  await page.evaluate(() => document.documentElement.style.setProperty("--ds-h-desktop-min", "0px"));
  await page.setViewportSize({ width: 1024, height: 360 });
  await expect(last).not.toBeInViewport();
  await nav.hover();
  await page.mouse.wheel(0, 720);
  await expect(last).toBeInViewport({ ratio: 1 });
  expect(await nav.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
});
