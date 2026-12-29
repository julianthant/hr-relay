import type { Page } from "@playwright/test";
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
      headings: groups.map(group => box(group.querySelector("span"))),
      headingInsets: groups.map(group => Number.parseFloat(getComputedStyle(group.querySelector("span") ?? group).paddingLeft)),
      groups: groups.map(box),
      rows: rows.map(box),
      icons: [nav.querySelector("header button svg"), ...rows.map(row => row.querySelector("svg"))].map(box),
      labels: [nav.querySelector("header button .truncate"), ...rows.map(row => row.querySelector(".truncate"))].map(box),
    };
  });
}

for (const { width, sidebar } of [{ width: 1024, sidebar: 232 }, { width: 1440, sidebar: 280 }]) {
  test(`the Settings sidebar keeps its measured rows and insets at ${width}`, { tag: "@settings" }, async ({ page }) => {
    await mount(page, "settings/load/loading", width);
    const boxes = await sidebarBoxes(page);
    const { nav, header, search } = boxes;
    expect(nav.width).toBe(sidebar);
    expect([header.y - nav.y, header.height]).toEqual([0, 42]);
    expect([search.x - nav.x, search.height, search.y - header.bottom]).toEqual([8, 32, 10]);
    expect(nav.right - search.right).toBe(9);
    expect(boxes.headings[0].y - search.bottom).toBe(16);
    expect(boxes.headings.map((heading, index) => heading.x - nav.x + boxes.headingInsets[index])).toEqual(boxes.headings.map(() => 16));
    expect(boxes.groups.slice(1).map((group, index) => group.y - boxes.groups[index].bottom)).toEqual(boxes.groups.slice(1).map(() => 16));
    for (const row of [boxes.back, ...boxes.rows]) expect([row.x - nav.x, row.height]).toEqual([8, 32]);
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
