import { ChatGptAccountStatusSchema, type AssistantAccessView } from "../../src/models/dashboard/chatgpt-account.js";
import { chatGptStatusFixture } from "../support/helpers/chatgpt-status-fixture.js";
import { primeSettings, tryDisabledLink } from "./interaction-probes.js";
import type { Page } from "@playwright/test";
import { analyticsPeriodLabel, shiftDate } from "../../src/dashboard/surfaces/activity/analytics-model.js";
import { DESKTOP_VIEWPORTS, type DashboardPage } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { holdDashboardSkeletonRead, holdSettingsCode, openWithColdSettingsHold } from "../support/helpers/dashboard/smoke/hold-dashboard-skeleton-read.js";
import { seedWorkbook } from "../support/helpers/dashboard/smoke/seed-workbook.js";
import { measure, OPEN_RUNS, REPORT_TOOLBAR, RUNS_SECTION } from "./skeleton-measurements.js";
import { expect, test } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";
test.use({ scenario: "live-lifecycle" });

const SHEETS = 'section[aria-label="Spreadsheets"]';
const RUN_PANEL = '[aria-label="Selected run logs"]', QUEUE = '[aria-label="Queue"]';
const RUN_LOADING = `${RUN_PANEL} div:has(> [aria-label="Loading logs"])`;
const RUN_SETTLED = `${RUN_PANEL} [role="region"][aria-label="Run logs"]`;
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
        "Run logs": dashboard.runPanel.getByRole("region", { name: "Run logs" }),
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
  test("switching to an uncached 90-day report keeps the previous Analytics report visible", async ({ dashboard, page, seeded }) => {
    await dashboard.openDataPage("Analytics");
    const exportButton = page.getByRole("button", { name: "Export", exact: true });
    const to = seeded.day;
    const from = shiftDate(to, -89);
    const priorPeriod = analyticsPeriodLabel({ from: shiftDate(to, -6), to });
    await expect(page.locator(REPORT_TOOLBAR).getByText(priorPeriod, { exact: true })).toBeVisible();
    await expect(exportButton).toBeEnabled();
    await page.getByRole("button", { name: "Show Person Lookup details" }).click();
    const openRuns = page.getByRole("button", { name: "Open runs", exact: true });
    const drillIn = page.getByRole("region", { name: "Analytics runs" });
    await expect(openRuns).toBeVisible();
    await expect(openRuns).toBeEnabled();
    const hold = await holdDashboardSkeletonRead(page, { pathname: "/api/v1/reports/activity/population", query: { from, to } });
    await measure(page, null, { act: async () => {
      await navigate(page, { activity: `${from}..${to}` });
      await expect(openRuns).toBeDisabled({ timeout: 1_500 });
      const attempt = await tryDisabledLink(openRuns);
      const { requestedAt, releasedAt } = await hold.evaluate(read => read.timing);
      expect.soft(requestedAt, "read began before the disabled click").toBeLessThanOrEqual(attempt.clickedAt);
      expect.soft(releasedAt, "read still pending after the disabled click").toBeUndefined();
      expect.soft(attempt.stayedOnReport, "disabled click leaves the report URL intact").toBe(true);
      await expect.soft(drillIn).toBeHidden();
      return attempt;
    }, settled: async () => {
      await expect(page.locator(REPORT_TOOLBAR).getByText(analyticsPeriodLabel({ from, to }), { exact: true })).toBeVisible();
      await expect(exportButton).toBeEnabled();
      await expect(openRuns).toBeEnabled();
      expect(await openRuns.evaluate(link => link.tabIndex), "restored link is keyboard reachable").toBe(0);
    }, scene: { analyticsPeriod: priorPeriod, keep: OPEN_RUNS }, hold });
    await openRuns.click();
    await expect(drillIn).toBeVisible();
  });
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
    await measure(page, open, { act: () => open.press("Enter"), settled: () => expect(dashboard.runPanel.getByRole("region", { name: "Run logs" })).toBeVisible(), scene: {
      pendingRegion: RUN_PANEL, bounds: { pending: RUN_LOADING, settled: RUN_SETTLED },
    }, hold });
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

async function generalFrame(page: Page, pending: boolean) {
  const frame = await page.waitForFunction(({ selector, pending }) => {
    const form = document.querySelector(selector);
    const target = pending ? form?.querySelector('[data-slot="skeleton"]') : form;
    if (!form || !target?.getClientRects().length || !target.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return null;
    const assistant = [...document.querySelectorAll('#dashboard-settings-content .ds-form-group[aria-label="Assistant"] > .settings-compact-row')];
    const rows = [...form.querySelectorAll(".ds-form-group > .settings-compact-row")];
    const boxes = [form, ...assistant, ...rows].map(element => element.getBoundingClientRect())
      .map(({ x, y, width, height }) => ({ x, y, width, height }));
    const links = [...document.querySelectorAll('nav[aria-label="Settings sections"] a[aria-current="page"]')].map(link => [link.textContent, link.getAttribute("href")]);
    return { boxes, labels: assistant.map(row => row.textContent), rows: rows.length, links, url: location.href };
  }, { selector: SETTINGS_FORM + (pending ? "[data-loading-layout]" : ":is(form)"), pending });
  const value = await frame.jsonValue();
  if (!value) throw new Error("Missing General frame");
  return value;
}

function settingsGeometry(name: string, assistantAccess?: AssistantAccessView) {
  test(`General keeps its layout through code and data loading ${name}`, async ({ dashboard, page, seeded }) => {
    const account = ChatGptAccountStatusSchema.parse({ ...chatGptStatusFixture({ state: "signed-out" }), assistantAccess });
    await page.route(seeded.baseUrl + "/api/v1/environment", route => route.fulfill({ json: { kind: "installed", profile: "development" } }));
    await page.route(seeded.baseUrl + "/api/v1/settings/chatgpt-account", route => route.fulfill({ json: account }));
    const { script, requests, editorResponse } = await holdSettingsCode(page, seeded.baseUrl);
    const hold = await openWithColdSettingsHold(page, seeded.baseUrl, () => dashboard.open());
    await expect(seededQueueCard(dashboard, dashboard.runId("doneRun"))).toBeVisible();
    const open = page.getByRole("button", { name: "Settings", exact: true });
    expect(requests).toEqual([]);
    const [code, route] = await Promise.all([generalFrame(page, true), script, open.click()]);
    expect(requests).toEqual(["GET script"]);
    await expect(page.getByRole("navigation", { name: "Settings sections" })).toBeHidden();
    const editor = editorResponse();
    await route.continue();
    expect((await editor).ok()).toBe(true);
    await expect(page.getByRole("navigation", { name: "Settings sections" })).toBeVisible();
    const data = await generalFrame(page, true);
    await hold.evaluate(read => read.startWindow());
    await expect(page.locator(THEME_FIELD)).toBeVisible();
    const settled = await generalFrame(page, false);
    expect(requests).toEqual(["GET script", "GET editor"]);
    expect(new URL(code.url).searchParams.getAll("day")).toEqual([seeded.day]);
    expect(new URL(code.url).searchParams.getAll("settings")).toEqual([""]);
    const usesKey = assistantAccess?.mode === "api-key";
    const labels = assistantAccess ? [/^Connection/u, usesKey ? /^API key/u : /^ChatGPT/u, /Full access/u] : [/ChatGPT/u, /Full access/u];
    for (const frame of [code, data, settled]) {
      expect(frame.url).toBe(code.url);
      expect(frame.links).toEqual(frame === code ? [] : [["General", "?settings=general"]]);
      expect(frame.labels).toEqual(labels.map(label => expect.stringMatching(label)));
      if (assistantAccess?.apiKeyProblem) expect(frame.labels[usesKey ? 1 : 0]).toContain("key file or its folder");
      expect(frame.rows).toBe(10);
    }
    for (const [index, box] of settled.boxes.entries()) {
      for (const key of ["x", "y", "width", "height"] as const) {
        const values = [code.boxes[index][key], data.boxes[index][key], box[key]];
        expect(Math.max(...values) - Math.min(...values), `General box ${index} ${key}`).toBeLessThanOrEqual(1);
      }
    }
  });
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
    settingsGeometry("without Connection");
    settingsGeometry("with Connection", { mode: "subscription", apiKeyAvailable: false });
    for (const mode of ["subscription", "api-key"] as const) {
      settingsGeometry(`with a refused key file in ${mode} mode`, { mode, apiKeyAvailable: false, apiKeyProblem: "CHATGPT_KEY_FILE_REFUSED" });
    }
    test.describe("after dashboard boot", afterBoot);
  });
}
