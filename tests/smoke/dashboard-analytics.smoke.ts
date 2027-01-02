import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { analyticsClock, shiftDate } from "../../src/dashboard/surfaces/activity/analytics-model.js";
import { ActivityPopulationSelectedReadSchema, ActivityPopulationSelectionSchema, type ActivityPopulationSelection } from "../../src/models/dashboard/activity.js";
import { canonicalJsonStringify } from "../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../src/rules/validation/sha256.js";
import { DESKTOP_VIEWPORTS, type DashboardPage } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, SEEDED_PREFERENCE_WRITE, test, type PageFailures } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";

test.use({ scenario: "everyday" });

const FRAMES = join(import.meta.dirname, ".output/analytics-frames");
const LONG_WORKFLOW = Array.from({ length: 10 }, () => "Synthetic Workflow").join(" ");
const LONG_PERSON = Array.from({ length: 10 }, () => "Synthetic Person").join(" ");

function withLongNames(selection: ActivityPopulationSelection): ActivityPopulationSelection {
  const population = selection.population.map(row => ({ ...row, title: LONG_PERSON }));
  const { snapshot, ...served } = selection.report;
  const workflows = served.workflows.map(row => row.registration.state === "registered"
    ? { ...row, registration: { ...row.registration, label: LONG_WORKFLOW } } : row);
  const report = { ...served, workflows };
  const reportDigest = sha256Hex(canonicalJsonStringify(report));
  const populationDigest = sha256Hex(canonicalJsonStringify({ population, successfulTiming: selection.successfulTiming }));
  return ActivityPopulationSelectionSchema.parse({ ...selection, population, report: { ...report, snapshot: { ...snapshot, reportDigest } },
    snapshot: { ...selection.snapshot, reportDigest, populationDigest } });
}

async function serveLongNames(page: Page) {
  const path = "/api/v1/reports/activity/population";
  await page.route(url => url.pathname === path, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: withLongNames(ActivityPopulationSelectionSchema.parse(await response.json())) });
  });
  await page.route(url => url.pathname === `${path}/selected`, async route => {
    const response = await route.fetch();
    const { selection, browse } = ActivityPopulationSelectedReadSchema.parse(await response.json());
    const renamed = browse && { ...browse, rows: browse.rows.map(row => ({ ...row, title: LONG_PERSON })), run: browse.run && { ...browse.run, title: LONG_PERSON } };
    await route.fulfill({ response, json: { selection: withLongNames(selection), browse: renamed } });
  });
}

async function openFirstRuns(dashboard: DashboardPage, page: Page) {
  await dashboard.open();
  await dashboard.openDataPage("Analytics");
  await page.getByRole("button", { name: /^Show .* details$/ }).first().click();
  await page.getByRole("button", { name: "Open runs" }).first().click();
  const list = page.getByRole("region", { name: "Analytics runs" });
  await expect(list.getByRole("table")).toBeVisible();
  return list;
}

async function boxOf(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error("Missing Analytics layout");
  return box;
}

async function expectOneLineInPaneCorner(page: Page, trail: Locator) {
  const pane = page.locator("#dashboard-settings-content");
  const area = await boxOf(pane);
  const path = await boxOf(trail);
  const width = await pane.evaluate(node => node.clientWidth);
  expect(Math.abs(path.x - area.x - 28)).toBeLessThanOrEqual(2);
  expect(Math.abs(area.x + width - path.x - path.width - 28)).toBeLessThanOrEqual(2);
  expect(Math.abs(path.y + path.height / 2 - area.y - 28)).toBeLessThanOrEqual(4);
  for (const item of await trail.getByRole("listitem").all()) {
    const name = await boxOf(item);
    expect(Math.abs(name.y + name.height / 2 - path.y - path.height / 2)).toBeLessThanOrEqual(1);
    expect(name.width).toBeGreaterThan(40);
    expect(name.x + name.width).toBeLessThanOrEqual(path.x + path.width + 1);
  }
}

async function expectLabelClearOf(page: Page, name: string, content: Locator) {
  const label = page.locator(".ds-tooltip");
  await expect(label).toHaveText(new RegExp(`^${name}`, "u"));
  const box = await boxOf(label);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(box.y + box.height).toBeLessThanOrEqual((await boxOf(content)).y);
}

async function keepsLongNamesReachable({ dashboard, failures, page }: { dashboard: DashboardPage; failures: PageFailures; page: Page }) {
  failures.allow(SEEDED_PREFERENCE_WRITE, "the seeded backend cannot save the chosen workflow");
  mkdirSync(FRAMES, { recursive: true });
  await serveLongNames(page);
  const list = await openFirstRuns(dashboard, page);
  const trail = page.getByRole("navigation", { name: "Analytics breadcrumbs" });
  await expectOneLineInPaneCorner(page, trail);
  const listName = await trail.locator('[aria-current="page"]').innerText();
  expect(listName).toContain(LONG_WORKFLOW);
  await list.getByRole("link", { name: /^Open run for/ }).first().click();
  const logs = list.getByRole("region", { name: "Selected run logs" });
  await expect(logs).toBeVisible();
  await expectOneLineInPaneCorner(page, trail);
  const [overview, parent] = [trail.getByRole("button", { name: "Analytics", exact: true }), trail.getByRole("button", { name: listName, exact: true })];
  const current = trail.locator('[aria-current="page"]');
  await expect(current).toHaveText(LONG_PERSON);
  for (const name of [parent, current]) expect(await name.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
  await current.hover();
  await expectLabelClearOf(page, LONG_PERSON, logs);
  await page.screenshot({ path: join(FRAMES, `long-names-${String(page.viewportSize()!.width)}.png`), animations: "disabled" });
  await overview.focus();
  await page.keyboard.press("Tab");
  await expect(parent).toBeFocused();
  await expectLabelClearOf(page, listName, logs);
  await page.keyboard.press("Enter");
  await expect(list.getByRole("table")).toBeVisible();
  await expect(trail.getByRole("button")).toHaveCount(1);
  await overview.press("Enter");
  await expect(dashboard.pageHeading("Analytics")).toBeVisible();
}

async function expectDatesAboveProfile(pane: Locator, dates: Locator, profile: Locator) {
  const area = await boxOf(pane);
  const label = await boxOf(profile);
  expect(area.y + area.height).toBeLessThanOrEqual(label.y);
  for (const control of await dates.all()) {
    const box = await boxOf(control);
    expect(box.y).toBeGreaterThanOrEqual(area.y);
    expect(box.y + box.height).toBeLessThanOrEqual(area.y + area.height);
    expect(box.y + box.height).toBeLessThanOrEqual(label.y);
  }
}

async function inspectsGroupedRunTimes({ dashboard, failures, page }: { dashboard: DashboardPage; failures: PageFailures; page: Page }) {
  failures.allow(SEEDED_PREFERENCE_WRITE, "the seeded backend cannot save the chosen workflow");
  await dashboard.open();
  await dashboard.openDataPage("Analytics");
  const runs = page.getByRole("region", { name: "Runs history", exact: true });
  const chart = runs.getByRole("figure", { name: "Runs per day" });
  await runs.getByRole("button", { name: / Dates$/u }).click();
  const loaded = page.waitForResponse(response => {
    const { pathname, searchParams } = new URL(response.url());
    const to = searchParams.get("to");
    return pathname.endsWith("/activity/population") && response.ok() && to !== null && searchParams.get("from") === shiftDate(to, -89);
  });
  await page.getByRole("menuitemradio", { name: "Last 90 days" }).click();
  const { report, population } = ActivityPopulationSelectionSchema.parse(await (await loaded).json());
  const firstDay = shiftDate(report.to, -5);
  const measured = population.flatMap(run =>
    run.day >= firstDay && run.day <= report.to && run.terminal && run.durationMs !== null ? [run] : []);
  expect(new Set(measured.map(run => run.durationMs)).size).toBeGreaterThan(1);
  const median = (rows: typeof measured) => {
    const durations = rows.flatMap(row => row.durationMs === null ? [] : [row.durationMs]).sort((a, b) => a - b);
    const middle = durations[Math.floor((durations.length - 1) / 2)];
    if (middle === undefined) throw new Error("The seeded bucket has no measured terminal runs");
    return analyticsClock(middle / 1000);
  };
  const cells = chart.getByRole("gridcell");
  await expect(cells).toHaveCount(13);
  await cells.last().hover();
  await expect(chart.locator("dl dd").last()).toHaveText(median(measured));
  await runs.getByRole("button", { name: "All workflows", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "Person Lookup", exact: true }).click();
  await cells.last().hover();
  await expect(chart.locator("dl dd").last()).toHaveText(median(measured.filter(run => run.workflowId === "person-lookup")));
}

async function keepsAssistantDatesClear({ dashboard, page }: { dashboard: DashboardPage; page: Page }) {
  await dashboard.open();
  await dashboard.openDataPage("Analytics");
  const pane = page.locator("#dashboard-settings-content");
  const profile = page.getByLabel("Runtime profile");
  const section = pane.getByRole("region", { name: "Assistant", exact: true });
  const dates = section.locator("header");
  const choices = dates.locator("label[data-segment]");
  await expect(profile).toBeVisible();
  await expect(choices).toHaveCount(2);
  await expect(pane.getByRole("table", { name: "Workflows", exact: true })).toBeVisible();
  await expect(section.getByRole("figure", { name: "Messages per day", exact: true })).toBeVisible();
  await dates.evaluate(header => header.scrollIntoView({ block: "end" }));
  await expectDatesAboveProfile(pane, choices, profile);
  await dates.getByRole("button", { name: / Dates$/u }).focus();
  await page.keyboard.press("Tab");
  const focused = choices.filter({ has: page.locator("input:focus-visible") });
  await expect(focused).toHaveCount(1);
  const ring = focused.locator("span");
  await expect(ring).toHaveCSS("outline-width", "2px");
  const moved = await pane.evaluate(node => {
    const before = node.scrollTop;
    node.scrollTop += 16;
    return node.scrollTop - before;
  });
  expect(moved).toBeGreaterThan(0);
  await expect(focused).toHaveCount(1);
  await expect(ring).toHaveCSS("outline-width", "2px");
  await expectDatesAboveProfile(pane, choices, profile);
  const box = await boxOf(ring);
  const area = await boxOf(pane);
  expect(box.y + box.height + 2).toBeLessThanOrEqual(area.y + area.height);
}

async function keepsRunsReachable({ dashboard, page }: { dashboard: DashboardPage; page: Page }) {
  await dashboard.open();
  await dashboard.openDataPage("Analytics");
  const runs = page.getByRole("region", { name: "Runs history", exact: true });
  const chart = runs.getByRole("figure", { name: "Runs per day" });
  const cells = chart.getByRole("gridcell");
  await runs.getByText("30d", { exact: true }).click();
  await expect(cells).toHaveCount(30);
  await cells.first().focus();
  await page.keyboard.press("End");
  await expect(cells.last()).toBeFocused();
  await expect(cells.last()).toHaveAttribute("aria-selected", "true");
  await runs.getByText("7d", { exact: true }).click();
  await expect(cells).toHaveCount(7);
  await expect(chart.locator('[role="gridcell"][tabindex="0"]')).toHaveCount(1);
  await runs.getByRole("button", { name: "All workflows", exact: true }).or(chart.locator("dl button")).last().focus();
  await page.keyboard.press("Tab");
  await expect(cells.first()).toBeFocused();
  await expect(cells.first()).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowRight");
  await expect(cells.nth(1)).toBeFocused();
}

for (const viewport of DESKTOP_VIEWPORTS) {
  test.describe(`analytics at ${String(viewport.width)}x${String(viewport.height)}`, () => {
    test.use({ viewport });

    test("Assistant dates and keyboard focus clear the runtime profile while scrolling", keepsAssistantDatesClear);

    test("Runs shows grouped medians for all workflows and a selected workflow", inspectsGroupedRunTimes);

    test("Runs remains reachable by Tab after shrinking the selected period", keepsRunsReachable);

    test("each Analytics period fits the pane with both calendar fields open", async ({ dashboard, page }) => {
      await dashboard.open();
      await dashboard.openDataPage("Analytics");
      const report = page.getByRole("region", { name: "Analytics report", exact: true });
      for (const name of ["Runs history", "Workflows", "Assistant"]) {
        const section = report.getByRole("region", { name, exact: true });
        await section.getByRole("button", { name: / Dates$/u }).click();
        await page.getByRole("menuitemradio", { name: "Custom date" }).click();
        const header = section.locator("header").first();
        await expect(header.getByRole("group", { name: "Custom dates" })).toBeVisible();
        await expect(header.locator("input[type=radio]")).toHaveCount(2);
        expect(await header.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      }
      expect(await report.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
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
      const list = await openFirstRuns(dashboard, page);
      await page.screenshot({ path: join(FRAMES, `drilldown-${String(viewport.width)}.png`), animations: "disabled" });
      await page.route("**/reports/activity/population/selected*", route => {
        if (route.request().postData()?.includes('"run"')) return route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
        return route.continue();
      });
      await list.getByRole("link", { name: /^Open run for/ }).first().click();
      await expect(list.getByRole("alert")).toBeVisible();
      expect(await list.getByRole("alert").count()).toBe(1);
      await expect(list.getByRole("button", { name: "Retry" })).toBeVisible();
      expect(await page.getByText(/could not load/i).count(), "the failure sentence appears once").toBe(1);
      await page.screenshot({ path: join(FRAMES, `run-unavailable-${String(viewport.width)}.png`), animations: "disabled" });
    });

    test("long names stay on one line in the pane corner and show in full clear of Logs", keepsLongNamesReachable);
  });
}
