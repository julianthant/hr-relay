import type { Locator, Page } from "@playwright/test";
import { expect } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";

function bounds(locator: Locator) {
  return locator.evaluate(node => {
    const { left, right, top, bottom } = node.getBoundingClientRect();
    return { left, right, top, bottom };
  });
}

export async function checkSectionHeader(section: Locator, title: string) {
  const header = section.locator("header");
  const heading = header.getByRole("heading", { level: 2, name: title, exact: true });
  await expect(heading).toHaveCSS("font-size", "16px");
  await expect(heading).toHaveCSS("font-weight", "500");
  await expect(header).toHaveCSS("border-bottom-width", "1px");
  await expect(header).toHaveCSS("border-top-width", "0px");
  const period = section.locator("[data-analytics-period]");
  await expect(period).toHaveCount(1);
  await expect(period).toHaveCSS("font-size", "13px");
  await expect(period).toHaveCSS("font-weight", "400");
  await expect(period).not.toHaveCSS("color", await heading.evaluate(node => getComputedStyle(node).color));
  const [box, date, name] = await Promise.all([bounds(header), bounds(period), bounds(heading)]);
  expect(date.left).toBe(name.left);
  expect(date.top).toBeGreaterThanOrEqual(name.bottom);
  expect(date.bottom).toBeLessThan(box.bottom);
  const trigger = header.getByRole("button", { name: "Jul 28 – Aug 3, 2026 · Last 7 days Dates", exact: true });
  await expect(trigger.locator("[data-analytics-period]")).toHaveCount(1);
  await expect(section.getByText("More", { exact: true })).toHaveCount(0);
  await expect(header.getByRole("radio")).toHaveCount(2);
  const group = header.locator("fieldset");
  const menu = await bounds(group);
  const last = title === "Assistant" ? group : header.getByRole("button", { name: "All workflows" });
  const edge = await bounds(last);
  expect(Math.abs(edge.right - box.right)).toBeLessThanOrEqual(1);
  expect(menu.left).toBeGreaterThan(date.right);
  expect(menu.top).toBeLessThan(name.bottom);
  expect(menu.top).toBe(edge.top);
  expect(menu.bottom).toBeLessThan(box.bottom);
  if (title !== "Assistant") {
    expect(edge.left).toBeGreaterThan(menu.right);
    expect(edge.left - menu.right).toBeLessThanOrEqual(12);
  }
}

export async function expectReportPath(page: Page, parents: number) {
  const path = page.getByRole("navigation", { name: "Analytics breadcrumbs" });
  await expect(path.getByRole("button")).toHaveCount(parents);
  const viewport = page.viewportSize();
  if (!viewport) throw new Error("Missing desktop viewport");
  for (const width of viewport.width === 1280 ? [1100, 1101, 1440, 1280] : [viewport.width]) {
    if (viewport.width === 1280) await page.setViewportSize({ ...viewport, width });
    const geometry = await path.evaluate(nav => {
      const pane = nav.closest<HTMLElement>(".settings-content");
      const first = nav.querySelector("button");
      if (!pane || !first) throw new Error("Missing Settings pane or Analytics parent");
      const edge = pane.getBoundingClientRect();
      const button = first.getBoundingClientRect();
      const box = nav.getBoundingClientRect();
      return {
        left: button.left - edge.left - pane.clientLeft,
        center: button.top + button.height / 2 - edge.top - pane.clientTop + pane.scrollTop,
        right: edge.left + pane.clientLeft + pane.clientWidth - box.right,
        height: box.height,
        overflow: pane.scrollWidth - pane.clientWidth,
      };
    });
    expect(geometry, `Analytics path at ${String(width)}px`).toEqual({ left: 28, center: 28, right: 28, height: 24, overflow: 0 });
  }
}
