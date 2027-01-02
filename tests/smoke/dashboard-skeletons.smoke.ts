import { primeSettings, tryDisabledLink } from "./interaction-probes.js";
import type { Page } from "@playwright/test";
import { analyticsPeriodLabel, shiftDate } from "../../src/dashboard/surfaces/activity/analytics-model.js";
import { DESKTOP_VIEWPORTS, type DashboardPage } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { holdDashboardSkeletonRead, openWithColdSettingsHold } from "../support/helpers/dashboard/smoke/hold-dashboard-skeleton-read.js";
import { seedWorkbook } from "../support/helpers/dashboard/smoke/seed-workbook.js";
import { measure, OPEN_RUNS, WORKFLOWS_SECTION, RUNS_SECTION } from "./skeleton-measurements.js";
import { expect, test } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";
test.use({ scenario: "live-lifecycle" });

const SHEETS = 'section[aria-label="Spreadsheets"]';
const RUN_PANEL = '[aria-label="Selected run logs"]', QUEUE = '[aria-label="Queue"]';
const RUN_LOADING = `${RUN_PANEL} div:has(> [aria-label="Loading logs"])`;
const RUN_SETTLED = `${RUN_PANEL} [role="region"][aria-label="Run data"]`;
const QUEUE_LOADING = `${QUEUE} [aria-label="Loading queue"]`;
const QUEUE_SETTLED = `${QUEUE} .queue-filter-content`;
const SETTINGS_FORM = '#dashboard-settings-content .settings-compact-form';
const THEME_FIELD = '[data-settings-path="appearance.theme"]';
const DATE_FEEDBACK = "Choose a valid date";
const FILE_NAME = "Synthetic roster.csv";
const SHEET_NAME = "Synthetic roster";
const CSV = ["Employee ID,Name", ...Array.from({ length: 60 }, (_, row) => `S${row},Sample ${row}`)].join("\n");

function navigate(page: Page, params: Record<string, string>) {
  return page.evaluate(next => {
    const url = new URL(location.href);
    for (const [key, value] of Object.entries(next)) url.searchParams.set(key, value);
    const state: unknown = history.state;
    history.replaceState(state, "", url);
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
  }, params);
}

async function dataPageLink(page: Page, label: string) {
  const sections = page.getByRole("navigation", { name: "Settings sections" });
  if (!(await sections.isVisible())) await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(sections).toBeVisible();
  return sections.getByRole("link", { name: label, exact: true });
}

function seededQueueCard(dashboard: DashboardPage, runId: string) {
  return dashboard.queue.locator(`[role="group"][data-demo-row-id="${runId}"]`);
}

function immediateReads() {
  for (const surface of ["first Settings", "warm Settings", "Spreadsheets", "Explorer", "Analytics", "Run logs"] as const) {
    test(`${surface} settles without an immediate-read skeleton`, async ({ dashboard, page }) => {
      const runId = dashboard.runId("doneRun");
      const control = surface === "Run logs" ? seededQueueCard(dashboard, runId).locator("button[data-queue-open]")
        : surface.endsWith("Settings") ? page.getByRole("button", { name: "Settings", exact: true }) : await dataPageLink(page, surface);
      const content = {
        "first Settings": page.locator(THEME_FIELD),
        "warm Settings": page.locator(THEME_FIELD),
        Spreadsheets: page.getByText("No spreadsheets yet", { exact: true }),
        Explorer: page.locator("#explorer-step-1"),
        Analytics: page.getByRole("figure", { name: "Runs per day" }),
        "Run logs": dashboard.runPanel.getByRole("region", { name: /^Run (?:data|logs)$/u }),
      }[surface];
      await primeSettings(surface, page, control, content);
      const activate = () => surface === "Run logs" ? control.press("Enter") : control.click();
      await measure(page, control, { act: activate, settled: () => expect(content).toBeVisible() });
    });
  }

}

function reportReads() {
  test("a held first Explorer read uses no guessed-height skeleton", async ({ page }) => {
    const open = await dataPageLink(page, "Explorer");
    const picker = page.getByRole("combobox", { name: "Explorer workflow" });
    const pickerSelector = 'button[aria-label="Explorer workflow"]';
    const hold = await holdDashboardSkeletonRead(page, { pathname: "/api/v1/explorer" });
    await measure(page, open, { act: async () => {
      await open.click();
      await picker.focus();
    }, settled: async () => {
      await expect(page.locator("#explorer-step-1")).toBeVisible();
      await expect(picker).toBeFocused();
    }, scene: { keep: { selector: pickerSelector }, focus: pickerSelector }, hold });
  });

  test("a held first Analytics read uses no guessed-height skeleton", async ({ page }) => {
    const open = await dataPageLink(page, "Analytics");
    const hold = await holdDashboardSkeletonRead(page, { pathname: "/api/v1/reports/activity/population" });
    await measure(page, open, { act: () => open.click(), settled: () => expect(page.locator(RUNS_SECTION)).toBeVisible(), hold });
  });

}

function rangeChange() {
  for (const section of ["Runs history", "Workflows"] as const) {
    test(`switching ${section} to an uncached 90-day report keeps the previous Analytics report visible`, async ({ dashboard, page, seeded }) => {
      await dashboard.openDataPage("Analytics");
      const workflows = page.locator(WORKFLOWS_SECTION);
      const runs = page.getByRole("region", { name: "Runs history", exact: true });
      const exportButton = page.getByRole("button", { name: "Export", exact: true });
      const to = seeded.day;
      const from = shiftDate(to, -89);
      const priorPeriod = analyticsPeriodLabel({ from: shiftDate(to, -6), to });
      await expect(workflows.getByText(priorPeriod, { exact: true })).toBeVisible();
      await expect(exportButton).toBeEnabled();
      await workflows.getByRole("button", { name: "Show Person Lookup details" }).click();
      const openRuns = workflows.getByRole("button", { name: "Open runs", exact: true });
      const drillIn = page.getByRole("region", { name: "Analytics runs" });
      await expect(openRuns).toBeVisible();
      await expect(openRuns).toBeEnabled();
      await expect(runs.getByText(priorPeriod, { exact: true })).toBeVisible();
      await (section === "Workflows" ? workflows : runs).getByRole("button", { name: / Dates$/u }).click();
      const selectRange = page.getByRole("menuitemradio", { name: "Last 90 days", exact: true });
      const hold = await holdDashboardSkeletonRead(page, { pathname: "/api/v1/reports/activity/population", query: { from, to } });
      await measure(page, selectRange, { act: async () => {
        await selectRange.click();
        if (section === "Runs history") {
          await expect(exportButton).toBeDisabled({ timeout: 1_500 });
          await expect(openRuns).toBeEnabled();
          return;
        }
        await expect(openRuns).toBeDisabled({ timeout: 1_500 });
        await expect(exportButton).toBeEnabled();
        const attempt = await tryDisabledLink(openRuns);
        const { requestedAt, releasedAt } = await hold.evaluate(read => read.timing);
        expect.soft(requestedAt, "read began before the disabled click").toBeLessThanOrEqual(attempt.clickedAt);
        expect.soft(releasedAt, "read still pending after the disabled click").toBeUndefined();
        expect.soft(attempt.stayedOnReport, "disabled click leaves the report URL intact").toBe(true);
        await expect.soft(drillIn).toBeHidden();
        return attempt;
      }, settled: async () => {
        const nextPeriod = analyticsPeriodLabel({ from, to });
        await expect(workflows.getByText(section === "Workflows" ? nextPeriod : priorPeriod, { exact: true })).toBeVisible();
        await expect(runs.getByText(section === "Runs history" ? nextPeriod : priorPeriod, { exact: true })).toBeVisible();
        await expect(exportButton).toBeEnabled();
        await expect(openRuns).toBeEnabled();
        expect(await openRuns.evaluate(link => link.tabIndex), "restored link is keyboard reachable").toBe(0);
      }, scene: { analyticsPeriod: { section, priorPeriod }, keep: OPEN_RUNS }, hold });
      await openRuns.press("Enter");
      await expect(drillIn).toBeVisible();
    });
  }
}

function sheetReads() {
  test("a held catalog read keeps its placeholders in the waiting region", async ({ page }) => {
    const open = await dataPageLink(page, "Spreadsheets");
    const hold = await holdDashboardSkeletonRead(page, { pathname: "/api/v1/workbooks/catalog" });
    await measure(page, open, { act: () => open.click(), settled: () => expect(page.getByText("No spreadsheets yet", { exact: true })).toBeVisible(),
      scene: { pendingRegion: '[aria-label="Loading spreadsheets"]' }, hold });
  });

  test("a held large sheet read reserves the grid and keeps the sheet heading mounted", async ({ dashboard, page, seeded }) => {
    await page.route("**/api/v1/environment", route => route.fulfill({ json: { kind: "installed", profile: "development" } }));
    const libraryId = await seedWorkbook(page, seeded.baseUrl, { name: SHEET_NAME, csv: CSV });
    await dashboard.openDataPage("Spreadsheets");
    const open = page.getByRole("listitem", { name: SHEET_NAME });
    const pin = page.getByRole("button", { name: `Pin ${SHEET_NAME}`, exact: true });
    const loading = `[aria-label="Opening ${SHEET_NAME}"]`;
    const hold = await holdDashboardSkeletonRead(page, { pathname: `/api/v1/workbooks/${encodeURIComponent(libraryId)}` });
    await measure(page, open, { act: async () => {
      await open.click();
      await pin.focus();
    }, settled: async () => {
      await expect(page.getByRole("searchbox", { name: "Search this sheet" })).toBeVisible();
      await expect(pin).toBeFocused();
    }, scene: {
      pendingRegion: loading, bounds: { pending: loading, settled: `${SHEETS} section[aria-label="Preview"]` },
      keep: { selector: `${SHEETS} h1`, text: SHEET_NAME }, focus: `${SHEETS} [aria-label="Pin ${SHEET_NAME}"]`,
    }, hold });
  });

  test("a held file read reserves the draft page's grid", async ({ dashboard, page }) => {
    await page.route("**/api/v1/environment", route => route.fulfill({ json: { kind: "installed", profile: "development" } }));
    await dashboard.openDataPage("Spreadsheets");
    await expect(page.getByText("No spreadsheets yet", { exact: true })).toBeVisible();
    const input = page.locator('input[type="file"][aria-label="Spreadsheet file"]').first();
    const hold = await holdDashboardSkeletonRead(page, { fileName: FILE_NAME });
    const loading = `${SHEETS} [aria-label="Opening ${SHEET_NAME}"]`;
    await measure(page, input, { act: () => input.setInputFiles({ name: FILE_NAME, mimeType: "text/csv", buffer: Buffer.from(CSV) }),
      settled: () => expect(page.getByRole("searchbox", { name: "Search this sheet" })).toBeVisible(), scene: {
        pendingRegion: loading, bounds: { pending: loading, settled: `${SHEETS} section[aria-label="Preview"]` },
      }, hold, event: "change" });
  });
}

function runReads() {
  test("a held run read stays inside the selected run panel", async ({ dashboard, page }) => {
    const runId = dashboard.runId("doneRun");
    const open = seededQueueCard(dashboard, runId).locator("button[data-queue-open]");
    const hold = await holdDashboardSkeletonRead(page, { run: runId });
    const loading = `${RUN_PANEL} div.log-strip .log-cell > .group`;
    const recorded = `${RUN_PANEL} nav .log-cell > .group:has(.log-meta)`;
    await measure(page, open, { act: () => open.press("Enter"), settled: () => expect(dashboard.runPanel.getByRole("region", { name: /^Run (?:data|logs)$/u })).toBeVisible(), scene: {
      pendingRegion: RUN_PANEL, bounds: { pending: RUN_LOADING, settled: RUN_SETTLED },
      rows: [
        { name: "timeline label", pending: `${loading} > :first-child`, settled: `${recorded} > .log-word` },
        { name: "timeline progress", pending: `${loading} > [data-slot="skeleton"]`, settled: `${recorded} > .log-word + span` },
        { name: "timeline status", pending: `${loading} > :last-child`, settled: `${recorded} > .log-meta` },
      ],
    }, hold });
    const timeline = dashboard.runPanel.getByRole("navigation", { name: "Run timeline" });
    await expect(timeline.locator(".log-cell")).toHaveCount(4);
    await expect(timeline.locator(".log-meta")).toHaveText(["Partly recorded", "Partly recorded", "Partly recorded"]);
    await expect(timeline.locator('[data-stage="pending"]')).toHaveCount(1);
    await expect(timeline.locator('[data-stage="pending"] .log-meta')).toHaveCount(0);
  });

  test("a held day snapshot confines the skeleton to the queue", async ({ dashboard, page, seeded }) => {
    const day = shiftDate(seeded.day, -1);
    const hold = await holdDashboardSkeletonRead(page, { day });
    await measure(page, null, { act: () => navigate(page, { day }), settled: async () => {
      await expect(page.getByRole("status", { name: "Loading queue" })).toBeHidden();
      await expect(dashboard.queue).toBeVisible();
    }, scene: { pendingRegion: QUEUE, bounds: { pending: QUEUE_LOADING, settled: QUEUE_SETTLED }, checkSessionBar: true }, hold });
  });

  for (const day of ["2099-01-01", "invalid-date"]) {
    test(`${day} promptly shows date feedback without loading the rail or Sessions bar`, async ({ page }) => {
      const hold = await holdDashboardSkeletonRead(page, { day });
      const feedback = page.getByText(DATE_FEEDBACK, { exact: true });
      await measure(page, null, { act: () => navigate(page, { day }), settled: () => expect(feedback).toBeVisible(), scene: {
        feedback: { selector: ".dashboard-queue-column span", text: DATE_FEEDBACK }, checkSessionBar: true,
      }, hold });
    });
  }
}

function afterBoot() {
  test.beforeEach(async ({ dashboard }) => {
    await dashboard.open();
    await expect(seededQueueCard(dashboard, dashboard.runId("doneRun"))).toBeVisible();
  });
  immediateReads();
  reportReads();
  rangeChange();
  sheetReads();
  runReads();
}

function coldSettings() {
  test("a held cold Settings read measures the fixed General form", async ({ dashboard, page, seeded }) => {
    const hold = await openWithColdSettingsHold(page, seeded.baseUrl, () => dashboard.open());
    await expect(seededQueueCard(dashboard, dashboard.runId("doneRun"))).toBeVisible();
    const open = page.getByRole("button", { name: "Settings", exact: true });
    const themeField = page.locator(THEME_FIELD);
    await measure(page, open, { act: async () => {
      await open.click();
      await expect(dashboard.pageHeading("General")).toBeVisible();
      await expect(themeField).toBeHidden();
      await hold.evaluate(read => read.startWindow());
    }, settled: () => expect(themeField).toBeVisible(), scene: {
      pendingRegion: SETTINGS_FORM, bounds: { pending: SETTINGS_FORM, settled: "form.settings-compact-form" },
    }, hold });
  });
}

for (const viewport of DESKTOP_VIEWPORTS) {
  test.describe(`dashboard skeletons at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport, colorScheme: "dark" });

    coldSettings();
    test.describe("after dashboard boot", afterBoot);
  });
}
