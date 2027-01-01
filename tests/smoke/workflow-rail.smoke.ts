import type { Locator } from "@playwright/test";
import { DESKTOP_VIEWPORTS, type DashboardPage } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { focusRing } from "../support/helpers/dashboard/smoke/focus-ring.js";
import { expect, SEEDED_PREFERENCE_WRITE, test } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";

const wrongPointers = (found: Element[]) => found
  .filter(element => getComputedStyle(element).cursor !== (element.matches(":disabled, [aria-disabled=true]") ? "default" : "pointer"))
  .map(element => element.getAttribute("aria-label") ?? element.textContent);

const headerButtons = (found: Element[]) => found.map(button => {
  const { x, width } = button.getBoundingClientRect();
  return { x, width, cursor: getComputedStyle(button).cursor };
});

function rowGeometry(label: Locator) {
  return label.evaluate(span => {
    const button = span.closest("button");
    const plus = button?.nextElementSibling;
    if (!button || !plus) throw new Error("Missing workflow action");
    const text = span.getBoundingClientRect();
    const target = plus.getBoundingClientRect();
    return {
      width: text.width,
      clipped: span.scrollWidth > span.clientWidth,
      gap: target.left - text.right,
      overlap: button.getBoundingClientRect().right > target.left,
      target: [target.width, target.height],
    };
  });
}

async function checkTooltipClearance(action: Locator, name = "Search Smart HR Transactions") {
  const tooltip = action.page().getByRole("tooltip", { name, exact: true });
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toBeInViewport({ ratio: 1 });
  await expect(tooltip).toHaveCSS("opacity", "1");
  await expect(action.page().getByRole("tooltip")).toHaveCount(1);
  await expect(action).toHaveCSS("opacity", "1");
  const tip = await tooltip.boundingBox();
  const plus = await action.boundingBox();
  if (!tip || !plus) throw new Error("Missing workflow tooltip or Start run target");
  const row = await action.locator("..").boundingBox();
  if (!row) throw new Error("Missing workflow row");
  expect(Math.round(tip.x - row.x - row.width), "The hover label sits outside the row").toBe(8);
  expect(tip.x).toBeGreaterThan(plus.x + plus.width);
  expect(tip.y).toBeLessThan(plus.y + plus.height);
  expect(tip.y + tip.height).toBeGreaterThan(plus.y);
  const workflows = action.page().getByRole("navigation", { name: "Workflows" });
  for (const workflow of ["Person Lookup", "OnBase Document Lookup"]) {
    const neighbor = await workflows.getByRole("button", { name: workflow, exact: true }).boundingBox();
    if (!neighbor) throw new Error(`Missing adjacent workflow ${workflow}`);
    expect(tip.x, `${name} clears ${workflow}`).toBeGreaterThan(neighbor.x + neighbor.width);
  }
}

async function checkHover(label: Locator, action: Locator) {
  await expect(action).toHaveCSS("opacity", "0");
  await expect(label).toHaveCSS("text-overflow", "ellipsis");
  await expect(label).toHaveCSS("white-space", "nowrap");
  const idle = await rowGeometry(label);
  expect(idle.width).toBeGreaterThan(0);
  expect(idle).toMatchObject({ clipped: true, gap: 8, overlap: false, target: [24, 24] });
  for (const control of [label, action]) {
    await control.hover();
    await checkTooltipClearance(action, control === label ? undefined : "Start run: Search Smart HR Transactions");
    await expect(action).toHaveCSS("opacity", "1");
    expect(await rowGeometry(label)).toEqual(idle);
  }
  return idle;
}

async function checkRowTargets(dashboard: DashboardPage, label: Locator, action: Locator) {
  const row = action.locator("..");
  const box = await row.boundingBox();
  const plus = await action.boundingBox();
  if (!box || !plus) throw new Error("Missing workflow row or Start run target");
  const middle = { x: plus.x - box.x + plus.width / 2, y: plus.y - box.y + plus.height / 2 };
  const lookup = dashboard.workflows.getByRole("button", { name: "Person Lookup", exact: true });
  for (const position of [{ x: middle.x, y: 2 }, { x: middle.x, y: box.height - 2 }, { x: box.width - 2, y: middle.y }]) {
    await row.click({ position });
    await expect(label).toHaveAttribute("aria-current", "page");
    await expect(dashboard.dialog).toHaveCount(0);
    await lookup.click();
    await expect(lookup).toHaveAttribute("aria-current", "page");
  }
  await action.click({ position: { x: 1, y: plus.height / 2 } });
  await expect(dashboard.dialog).toBeVisible();
  await dashboard.page.keyboard.press("Escape");
  await expect(dashboard.dialog).toHaveCount(0);
}

async function checkSelection(dashboard: DashboardPage) {
  const { page } = dashboard;
  const current = dashboard.workflows.locator('button[aria-current="page"]');
  await expect(current).toHaveAccessibleName("Person Lookup");
  await expect(current).toHaveCSS("content", "none", { pseudo: "before" });
  const search = dashboard.workflows.getByRole("button", { name: "Search Smart HR Transactions", exact: true });
  const action = dashboard.workflows.getByRole("button", { name: "Start run: Search Smart HR Transactions", exact: true });
  const label = search.locator(".truncate");
  const idle = await checkHover(label, action);
  await checkRowTargets(dashboard, search, action);
  await search.click();
  await expect(search).toHaveAttribute("aria-current", "page");
  const lookup = dashboard.workflows.getByRole("button", { name: "Person Lookup", exact: true });
  await lookup.hover();
  await page.keyboard.press("Tab");
  await expect(action).toBeFocused();
  await expect(action).toHaveCSS("outline-style", "solid");
  await expect(action).toHaveCSS("opacity", "1");
  expect(await rowGeometry(label)).toEqual(idle);
  await page.keyboard.press("Shift+Tab");
  await expect(search).toBeFocused();
  await expect(search).toHaveCSS("outline-style", "solid");
  await expect.poll(async () => (await focusRing(search)).cut).toEqual([]);
  await checkTooltipClearance(action);
  expect(await rowGeometry(label)).toEqual(idle);
  await expect(action).toHaveCSS("opacity", "1");
  await page.keyboard.press("Shift+Tab");
  const start = dashboard.workflows.getByRole("button", { name: "Start run: Person Lookup" });
  if (await start.count()) {
    await expect(start).toBeFocused();
    await page.keyboard.press("Shift+Tab");
  }
  await expect(lookup).toHaveCSS("content", "none", { pseudo: "before" });
  await expect(current).toHaveCSS("content", "none", { pseudo: "before" });
  await expect(current).toHaveCSS("border-radius", "10px");
  await expect(current).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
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
