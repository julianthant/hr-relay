import { test as browserTest, type Page, type Request } from "@playwright/test";
import { DATA_PAGE_LABELS, DESKTOP_VIEWPORTS, WORKFLOW_LABELS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, SEEDED_PREFERENCE_WRITE, test, watchPageDiagnostics } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";

test.use({ scenario: "live-lifecycle" });

browserTest("navigating away from a pending read produces no page diagnostic", async ({ page }) => {
  const seen = watchPageDiagnostics(page);
  const origin = "http://smoke.test";
  const readUrl = `${origin}/pending-read`;
  await page.route(`${origin}/page-*`, route => route.fulfill({ contentType: "text/html", body: "<h1>Smoke page</h1>" }));
  await page.route(readUrl, () => undefined);
  await page.goto(`${origin}/page-before`);
  const started = page.waitForRequest(readUrl);
  const failed = page.waitForEvent("requestfailed", request => request.url() === readUrl);
  await page.evaluate(url => { void fetch(url).catch(() => undefined); }, readUrl);
  await started;
  await page.goto(`${origin}/page-after`);
  expect((await failed).failure()?.errorText).toBe("net::ERR_ABORTED");
  expect(seen).toEqual([]);
});

browserTest("HTTP 500 and connection failures on reads produce page diagnostics", async ({ page }) => {
  const seen = watchPageDiagnostics(page);
  const origin = "http://smoke.test";
  const readUrl = `${origin}/failed-read`;
  const resetUrl = `${origin}/reset-read`;
  await page.route(`${origin}/`, route => route.fulfill({ contentType: "text/html", body: "<h1>Smoke page</h1>" }));
  await page.route(readUrl, route => route.fulfill({ status: 500 }));
  await page.route(resetUrl, route => route.abort("connectionreset"));
  await page.goto(`${origin}/`);
  expect(await page.evaluate(async url => (await fetch(url)).status, readUrl)).toBe(500);
  expect(seen).toContain(`http 500: GET ${readUrl}`);
  const failed = page.waitForEvent("requestfailed", request => request.url() === resetUrl);
  await page.evaluate(url => { void fetch(url).catch(() => undefined); }, resetUrl);
  await failed;
  expect(seen).toContain(`requestfailed: ${resetUrl} net::ERR_CONNECTION_RESET`);
});

function nextSearchRead(page: Page): Promise<Request> {
  return page.waitForEvent("requestfinished", request => new URL(request.url()).pathname === "/api/v1/search");
}

async function openSearch(page: Page): Promise<void> {
  const read = nextSearchRead(page);
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await read;
}

test("the themed shell places notifications at the top center and clips its desktop canvas", async ({ dashboard, page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await dashboard.open();
  const root = page.locator("[data-app-root]");
  await expect(root).toHaveAttribute("data-demo-theme", /^(dark|light)$/u);
  const viewport = root.locator('[data-slot="toast-viewport"]');
  await expect(viewport).toHaveCSS("color-scheme", (await root.getAttribute("data-demo-theme")) ?? "");
  await expect(viewport).toHaveCSS("position", "fixed");
  await expect(viewport).toHaveCSS("pointer-events", "none");
  expect(await viewport.evaluate(element => {
    const { x, y, width } = element.getBoundingClientRect();
    return { center: x + width / 2, top: y, width };
  })).toEqual({ center: 640, top: 12, width: 400 });

  await expect(root).toHaveCSS("height", "800px");
  await page.setViewportSize({ width: 900, height: 650 });
  await expect(root).toHaveCSS("width", "1024px");
  await expect(root).toHaveCSS("height", "720px");
  await expect(root).toHaveCSS("overflow-x", "hidden");
  await expect(root).toHaveCSS("overflow-y", "hidden");
});

for (const viewport of DESKTOP_VIEWPORTS) {
  test.describe(`shell at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test("every workflow and data page renders its heading without sideways scroll", async ({ dashboard, failures }) => {
      failures.allow(SEEDED_PREFERENCE_WRITE, "the seeded backend cannot save the chosen workflow");
      await dashboard.open();
      for (const label of WORKFLOW_LABELS) {
        await dashboard.openWorkflow(label);
        await dashboard.expectNoSidewaysScroll();
      }
      for (const label of DATA_PAGE_LABELS) {
        await dashboard.openDataPage(label);
        await dashboard.expectNoSidewaysScroll();
      }
    });
  });
}

test("the collapsed sidebar still opens a workflow and a data page", async ({ dashboard, failures, page }) => {
  failures.allow(SEEDED_PREFERENCE_WRITE, "the seeded backend cannot save the chosen workflow");
  await dashboard.open();
  const collapse = page.getByRole("button", { name: "Collapse sidebar" });
  await collapse.hover();
  await expect(page.getByRole("tooltip", { name: "Collapse sidebar" })).toBeAttached();
  await collapse.click();
  await expect(page.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
  await expect(dashboard.workflows).toBeHidden();
  await page.getByRole("button", { name: "Expand sidebar" }).click();
  const separations = dashboard.workflows.getByRole("button", { name: "Separations", exact: true });
  await separations.click();
  await expect(separations).toHaveAttribute("aria-current", "page");
  await expect(dashboard.pageHeading("Separations queue")).toBeVisible();
  await collapse.click();
  await expect(dashboard.workflows).toBeHidden();
  await page.getByRole("button", { name: "Expand sidebar" }).press("Enter");
  const lookup = dashboard.workflows.getByRole("button", { name: "Person Lookup", exact: true });
  await lookup.press("Enter");
  await expect(lookup).toHaveAttribute("aria-current", "page");
  await expect(dashboard.pageHeading("Person Lookup queue")).toBeVisible();
  await collapse.click();
  await page.getByRole("button", { name: "Settings", exact: true }).press("Enter");
  await page.getByRole("link", { name: "Explorer", exact: true }).press("Enter");
  await expect(dashboard.pageHeading("Explorer")).toBeVisible();
  await page.getByRole("button", { name: "Back to app, Close settings" }).click();
  await page.getByRole("button", { name: "Expand sidebar" }).click();
  await expect(page.getByRole("button", { name: "Collapse sidebar" })).toBeVisible();
});

test("search lists runs for a workflow name and opens the chosen run", async ({ dashboard, page }) => {
  await dashboard.open();
  await openSearch(page);
  const query = page.getByRole("combobox", { name: "Search Relay" });
  await expect(query).toBeFocused();
  await query.fill("person");
  const result = page.getByRole("listbox", { name: "Results" }).getByRole("option", { name: /Done/ });
  await expect(result).toHaveCount(1);
  await result.click();
  await dashboard.expectRunOpen(dashboard.runId("doneRun"));
});

test("search keeps focus and typing after ArrowDown", async ({ dashboard, page }) => {
  await dashboard.open();
  await openSearch(page);
  const query = page.getByRole("combobox", { name: "Search Relay" });
  await query.press("ArrowDown");
  await expect(query).toBeFocused();
  await page.keyboard.type("person");
  await expect(query).toHaveValue("person");
});

test("search shows the empty state for a query with no match", async ({ dashboard, page }) => {
  await dashboard.open();
  await openSearch(page);
  const query = page.getByRole("combobox", { name: "Search Relay" });
  const dialog = page.getByRole("dialog", { name: "Search Relay" });
  const before = await dialog.boundingBox();
  expect(before).not.toBeNull();
  await query.fill("no such thing anywhere");
  await expect(page.getByRole("status").filter({ hasText: "No matches" })).toBeVisible();
  expect(await dialog.boundingBox()).toEqual(before);
});

test("Escape closes search when the query is empty", async ({ dashboard, page }) => {
  await dashboard.open();
  await openSearch(page);
  const query = page.getByRole("combobox", { name: "Search Relay" });
  await expect(query).toHaveValue("");
  await page.keyboard.press("Escape");
  await expect(query).toBeHidden();
});

test("Escape clears a populated search, then closes it", async ({ dashboard, page }) => {
  await dashboard.open();
  await openSearch(page);
  const dialog = page.getByRole("dialog", { name: "Search Relay" });
  const query = dialog.getByRole("combobox", { name: "Search Relay" });
  const populated = nextSearchRead(page);
  await query.fill("person");
  await expect(query).toHaveValue("person");
  await populated;
  const cleared = nextSearchRead(page);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await expect(query).toHaveValue("");
  await cleared;
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("the bell opens notifications in a popover and the sidebar keeps its workflows", async ({ dashboard, page }) => {
  await dashboard.open();
  await page.getByRole("button", { name: /^Notifications, \d+ unread$/ }).click();
  const popover = page.getByRole("dialog", { name: "Notifications" });
  await expect(popover).toBeVisible();
  await expect(page.locator(".workflow-rail")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(popover).toBeHidden();
  await expect(dashboard.workflows).toBeVisible();
});

test("Back, Forward and Reload follow the URL", async ({ dashboard, failures, page }) => {
  failures.allow(SEEDED_PREFERENCE_WRITE, "the seeded backend cannot save the chosen workflow");
  await dashboard.open();
  await dashboard.openWorkflow("Separations");
  await dashboard.openDataPage("Analytics");
  const exportReport = page.getByRole("button", { name: "Export", exact: true });
  await expect(exportReport).toBeEnabled();
  await dashboard.settleReads();
  await page.goBack();
  await expect(dashboard.pageHeading("General")).toBeVisible();
  await dashboard.settleReads();
  await page.goBack();
  await expect(dashboard.pageHeading("Separations queue")).toBeVisible();
  await dashboard.settleReads();
  await page.goForward();
  await dashboard.settleReads();
  await page.goForward();
  await expect(dashboard.pageHeading("Analytics")).toBeVisible();
  await expect(exportReport).toBeEnabled();
  await dashboard.settleReads();
  await page.reload();
  await expect(dashboard.pageHeading("Analytics")).toBeVisible();
  await expect(exportReport).toBeEnabled();
  await dashboard.settleReads();
});
