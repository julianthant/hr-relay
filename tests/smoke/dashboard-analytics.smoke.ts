import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, SEEDED_PREFERENCE_WRITE, test } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";

test.use({ scenario: "everyday" });

const FRAMES = join(import.meta.dirname, ".output/states/analytics-frames");

async function expectWorkflowFocus(control: Locator) {
  await expect(control).toBeFocused();
  const clearance = await control.evaluate(node => {
    const port = node.closest<HTMLElement>(".settings-content");
    const heading = node.closest("table")?.querySelector("thead th");
    if (!port || !heading) throw new Error("Missing Settings scroller or Workflows heading");
    const style = getComputedStyle(node);
    const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
    if (style.outlineStyle === "none") throw new Error("Missing workflow focus ring");
    const rect = node.getBoundingClientRect();
    const edge = port.getBoundingClientRect().top + port.clientTop;
    const header = heading.getBoundingClientRect();
    return {
      ring, pinned: Math.round(header.top - edge),
      above: rect.top - ring - header.bottom,
      below: edge + port.clientHeight - rect.bottom - ring,
    };
  });
  expect(clearance.ring).toBeGreaterThan(0);
  expect(clearance.pinned).toBe(0);
  expect(clearance.above).toBeGreaterThanOrEqual(0);
  expect(clearance.below).toBeGreaterThanOrEqual(0);
}

async function returnToWorkflow(page: Page, table: Locator) {
  const disclosure = table.getByRole("button", { name: /^(Show|Hide) Oath Upload details$/u });
  await disclosure.press("Enter");
  const runs = table.getByRole("button", { name: "Open runs" });
  await expect(runs).toBeEnabled();
  await page.keyboard.press("Tab");
  await expect(runs).toBeFocused();
  const covered = await disclosure.evaluate(node => {
    const port = node.closest<HTMLElement>(".settings-content");
    const heading = node.closest("table")?.querySelector("thead th");
    if (!port || !heading) throw new Error("Missing Settings scroller or Workflows heading");
    const edge = port.getBoundingClientRect().top + port.clientTop;
    const before = node.getBoundingClientRect();
    port.scrollTop += before.top + before.height / 2 - edge - 21;
    const rect = node.getBoundingClientRect();
    return rect.top >= edge && rect.bottom <= heading.getBoundingClientRect().bottom;
  });
  expect(covered).toBe(true);
  await expectWorkflowFocus(runs);
  await page.keyboard.press("Shift+Tab");
  await expectWorkflowFocus(disclosure);
  await page.keyboard.press("Tab");
  await expectWorkflowFocus(runs);
  await page.keyboard.press("Shift+Tab");
  await expectWorkflowFocus(disclosure);
  await page.keyboard.press("Enter");
}

async function expectStickyHeadings(page: Page, table: Locator) {
  for (const mac of [false, true]) {
    await page.evaluate(enabled => { document.body.toggleAttribute("data-mac-window", enabled); }, mac);
    const offsets = await table.evaluate(node => {
      const port = node.closest<HTMLElement>(".settings-content");
      if (!port) throw new Error("Missing Settings scroller");
      const edge = port.getBoundingClientRect().top + port.clientTop;
      port.scrollTop += node.getBoundingClientRect().top - edge + 64;
      return {
        past: edge - node.getBoundingClientRect().top,
        headings: [...node.querySelectorAll("thead th")].map(cell => Math.round(cell.getBoundingClientRect().top - edge)),
      };
    });
    expect(offsets.past).toBeGreaterThan(36);
    expect(offsets.headings).toEqual([0, 0, 0, 0, 0, 0, 0]);
  }
}

async function expectPeriodUnderline(section: Locator, selected: "7d" | "30d" | null) {
  for (const label of ["7d", "30d"]) {
    await expect(section.getByText(label, { exact: true })).toHaveCSS("text-decoration-line", label === selected ? "underline" : "none");
  }
}

const RUNS_MONTH = "Jul 5 – Aug 3, 2026";

async function checkDayPreview(runs: Locator, report: Locator) {
  const period = runs.locator("[data-analytics-period]");
  const total = runs.locator(".analytics-legend dd").first();
  const day = runs.getByRole("gridcell", { name: /^Jul 8:/u });
  const bars = runs.locator(".analytics-stack");
  const outside = runs.getByText("7d", { exact: true });
  await outside.hover();
  await expect(period).toHaveText(RUNS_MONTH);
  await expect(bars).toHaveCount(30);
  const table = runs.getByRole("table", { name: "Runs per day" });
  const counts = table.locator("tbody td:first-of-type");
  await expect(counts).toHaveCount(30);
  const heading = runs.getByRole("heading", { name: "Run history" });
  const initial = await bounds(heading);
  const monthTotal = (await counts.allTextContents()).reduce((sum, count) => sum + Number(count), 0);
  const dayTotal = await table.getByRole("row", { name: /^Jul 8 /u }).getByRole("cell").first().innerText();
  await expect(total).toHaveText(String(monthTotal));
  expect(monthTotal).toBeGreaterThan(Number(dayTotal));
  for (const input of ["pointer", "keyboard"]) {
    if (input === "pointer") await day.hover();
    else {
      await runs.getByRole("gridcell", { name: /^Jul 7:/u }).press("ArrowRight");
      await expect(day).toBeFocused();
    }
    await expect(period).toHaveText("Jul 8, 2026");
    await expect(runs.getByRole("radio", { name: "30d" })).toBeChecked();
    await expect(runs.getByRole("button", { name: `${RUNS_MONTH} · Last 30 days Dates` })).toBeVisible();
    const inspected = await bounds(heading);
    expect(inspected.right - inspected.left).toBe(initial.right - initial.left);
    await expect(total).toHaveText(dayTotal);
    await expect(bars.nth(3)).toHaveCSS("opacity", "1");
    await expect(bars.nth(4)).toHaveCSS("opacity", "0.38");
    await expect(runs.page().getByRole("tooltip")).toHaveCount(0);
    await expect(report).toBeVisible();
    if (input === "pointer") await outside.hover();
    else await day.press("Shift+Tab");
    await expect(period).toHaveText(RUNS_MONTH);
    await expect(total).toHaveText(String(monthTotal));
    await expect(bars.nth(4)).toHaveCSS("opacity", "1");
    await expect(report).toBeVisible();
  }
}

function bounds(locator: Locator) {
  return locator.evaluate(node => {
    const { left, right, top, bottom } = node.getBoundingClientRect();
    return { left, right, top, bottom };
  });
}

async function checkSectionHeader(section: Locator, title: string) {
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

async function checkSectionPeriods(page: Page) {
  const runs = page.getByRole("region", { name: "Runs history", exact: true });
  const workflows = page.getByRole("region", { name: "Workflows", exact: true });
  const assistant = page.getByRole("region", { name: "Assistant", exact: true });
  await checkSectionHeader(runs, "Run history");
  await checkSectionHeader(workflows, "Workflows");
  await checkSectionHeader(assistant, "Assistant");
  const week = runs.getByRole("radio", { name: "7d" });
  await week.press("ArrowRight");
  const month = runs.getByRole("radio", { name: "30d" });
  await expect(month).toBeChecked();
  await expect(month).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(runs.getByRole("button", { name: "All workflows" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(month).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  const dates = runs.getByRole("button", { name: `${RUNS_MONTH} · Last 30 days Dates` });
  await expect(dates).toBeFocused();
  await dates.press("Enter");
  await expect(page.getByRole("menuitemradio", { name: "Last 30 days" })).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(dates).toBeFocused();
  const report = page.getByText(`Full report · All workflows · ${RUNS_MONTH}`, { exact: true });
  await expect(report).toBeVisible();
  await expect(workflows.getByRole("radio", { name: "7d" })).toBeChecked();
  await workflows.getByRole("button", { name: / Dates$/u }).click();
  await expect(page.getByRole("menuitemradio", { name: "Last 7 days" })).toBeChecked();
  await page.getByRole("menuitemradio", { name: "Last 90 days" }).click();
  await expect(workflows.getByRole("radio", { checked: true })).toHaveCount(0);
  await expect(workflows.getByRole("button", { name: "May 6 – Aug 3, 2026 · Last 90 days Dates" })).toBeVisible();
  await expect(assistant.getByRole("radio", { name: "7d" })).toBeChecked();
  await expect(assistant.getByRole("button", { name: "All workflows" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Export", exact: true })).toBeEnabled();
  await expect(report).toBeVisible();
  await expect(month).not.toBeFocused();
  await expectPeriodUnderline(runs, null);
  await expect(workflows.locator("[data-analytics-period]")).toHaveText("May 6 – Aug 3, 2026");
  await expect(assistant.locator("[data-analytics-period]")).toHaveText("Jul 28 – Aug 3, 2026");
  await checkDayPreview(runs, report);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ forcedColors: "active", colorScheme });
    await runs.getByText("7d", { exact: true }).hover();
    await expectPeriodUnderline(runs, "30d");
    await expectPeriodUnderline(workflows, null);
    await expect(assistant.getByRole("radio", { name: "7d" })).toBeChecked();
    await expectPeriodUnderline(assistant, "7d");
  }
  await assistant.getByRole("button", { name: "Jul 28 – Aug 3, 2026 · Last 7 days Dates", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "Custom date" }).click();
  const customDates = assistant.getByRole("group", { name: "Custom dates", exact: true });
  await expect(customDates).toBeVisible();
  await expect(assistant.getByRole("radio", { checked: true })).toHaveCount(0);
  await expectPeriodUnderline(assistant, null);
  await expect(report).toBeVisible();
  await assistant.getByRole("button", { name: "Jul 28 – Aug 3, 2026 · Custom date Dates", exact: true }).click();
  await expect(page.getByRole("menuitemradio", { name: "Custom date" })).toBeChecked();
  await page.getByRole("menuitemradio", { name: "Last 90 days" }).click();
  await expect(customDates).toBeHidden();
  const longDates = assistant.getByRole("button", { name: /Last 90 days Dates$/u });
  await longDates.press("Enter");
  await expect(page.getByRole("menuitemradio", { name: "Last 90 days" })).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(longDates).toBeFocused();
  await expect(assistant.getByRole("button", { name: "May 6 – Aug 3, 2026 · Last 90 days Dates", exact: true })).toBeVisible();
  await expect(assistant.locator("[data-analytics-period]")).toHaveText("May 6 – Aug 3, 2026");
  await expect(month).toBeChecked();
  await expect(assistant.getByRole("radio", { checked: true })).toHaveCount(0);
  await expectPeriodUnderline(assistant, null);
  await expect(report).toBeVisible();
}

for (const viewport of DESKTOP_VIEWPORTS) {
  test.describe(`analytics at ${String(viewport.width)}x${String(viewport.height)}`, () => {
    test.use({ viewport });

    test("sticks Workflows headings to the Settings scrollport in both shells", async ({ dashboard, page, failures }) => {
      failures.allow(SEEDED_PREFERENCE_WRITE, "the seeded backend cannot save the chosen workflow");
      await dashboard.open();
      await dashboard.openDataPage("Analytics");
      const table = page.getByRole("table", { name: "Workflows", exact: true });
      await expect(table.getByRole("columnheader", { name: "Workflow", exact: true })).toBeVisible();
      await expectStickyHeadings(page, table);
      const workflows = page.getByRole("region", { name: "Workflows", exact: true });
      await workflows.getByRole("radio", { name: "7d" }).press("ArrowRight");
      await expect(workflows.getByRole("radio", { name: "30d" })).toBeChecked();
      await expect(workflows.getByRole("region", { name: "Workflows results" })).not.toHaveAttribute("aria-busy", "true");
      for (const mac of [false, true]) {
        await page.evaluate(enabled => { document.body.toggleAttribute("data-mac-window", enabled); }, mac);
        await returnToWorkflow(page, table);
      }
    });

    test("changes only the focused period and keeps the export on Runs", async ({ dashboard, page, failures }) => {
      failures.allow(SEEDED_PREFERENCE_WRITE, "the seeded backend cannot save the chosen workflow");
      await dashboard.open();
      await dashboard.openDataPage("Analytics");
      await checkSectionPeriods(page);
    });

    test("the page takes focus on navigation with no ring on Analytics or Spreadsheets", async ({ dashboard, failures, page }) => {
      failures.allow(SEEDED_PREFERENCE_WRITE, "the seeded backend cannot save the chosen workflow");
      await dashboard.open();
      for (const label of ["Analytics", "Spreadsheets"]) {
        await dashboard.openDataPage(label);
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Tab");
        await page.evaluate(() => document.getElementById("dashboard-settings-content")?.focus());
        const ring = await page.evaluate(() => {
          const style = getComputedStyle(document.activeElement ?? document.body);
          return { id: document.activeElement?.id, style: style.outlineStyle, width: style.outlineWidth };
        });
        expect(ring.id, `${label} focus target`).toBe("dashboard-settings-content");
        expect(ring.style === "none" || ring.width === "0px", `${label} draws no focus ring`).toBe(true);
        await expect(dashboard.pageHeading(label)).toBeVisible();
        expect(await dashboard.pageHeading(label).evaluate(el => getComputedStyle(el).outlineStyle)).toBe("none");
      }
    });
  });
}

for (const viewport of DESKTOP_VIEWPORTS) {
  test.describe(`analytics drilldown at ${String(viewport.width)}x${String(viewport.height)}`, () => {
    test.use({ viewport, scenario: "live-lifecycle" });

    test("frames: the drilldown and a run that cannot load", async ({ dashboard, failures, page }) => {
      failures.allow(SEEDED_PREFERENCE_WRITE, "the seeded backend cannot save the chosen workflow");
      failures.allow(/^http 500: POST .*\/reports\/activity\/population\/selected/, "the run detail read is refused to show the failure frame");
      failures.allow(/^console: Failed to load resource/, "the refused run detail read");
      mkdirSync(FRAMES, { recursive: true });
      await dashboard.open();
      await dashboard.openDataPage("Analytics");
      await page.getByRole("button", { name: /^Show .* details$/ }).first().click();
      await page.getByRole("button", { name: "Open runs" }).first().click();
      const list = page.getByRole("region", { name: "Analytics runs" });
      await expect(list.getByRole("table")).toBeVisible();
      await page.screenshot({ path: join(FRAMES, `drilldown-${String(viewport.width)}.png`), animations: "disabled" });
      await page.route("**/reports/activity/population/selected*", route => {
        if (route.request().postData()?.includes('"run"')) return route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
        return route.continue();
      });
      await list.getByRole("link", { name: /^Open logs for/ }).first().click();
      await expect(list.getByRole("alert")).toBeVisible();
      expect(await list.getByRole("alert").count()).toBe(1);
      await expect(list.getByRole("button", { name: "Retry" })).toBeVisible();
      expect(await page.getByText(/could not load/i).count(), "the failure sentence appears once").toBe(1);
      await page.screenshot({ path: join(FRAMES, `run-unavailable-${String(viewport.width)}.png`), animations: "disabled" });
    });
  });
}
