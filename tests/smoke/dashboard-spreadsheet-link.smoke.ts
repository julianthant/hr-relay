import type { Locator, Page, Response } from "@playwright/test";
import { encodeSavedWorkbook, SavedWorkbookWireSchema, WorkbookImportResultSchema } from "../../src/models/dashboard/workbooks.js";
import { DESCRIPTORS } from "../../src/backend/app/registries/workflow-registry.js";
import type { WorkbookSyncCommand } from "../../src/backend/workbooks/workbook-library-service.js";
import { sheetsStoryServer } from "../support/fixtures/dashboard/spreadsheets-story-fixtures.js";
import { MOCK_DIST_DIR } from "../support/helpers/dashboard/served-fixtures/bundle.js";
import { startSeededServer } from "../support/helpers/dashboard/served-fixtures/seeded-bff.js";
import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, test as base } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";

const name = "Synthetic linked workbook";
const importPath = "/api/v1/workbooks/import";
const headers = ["Legal name", "Employee ID", "Alternate key"];
const data = [
  ["Fixture Alpha", "10000001", "10-000101"],
  ["Fixture Beta", "10000002", "10-000102"],
];
const sourceRows = [["Synthetic export", "", ""], headers, ...data];

type LinkRequests = { link: string; importPosts: number; downloads: WorkbookSyncCommand[] };
type SavedWorkbookWire = ReturnType<typeof SavedWorkbookWireSchema.parse>;

const test = base.extend<{ linkRequests: LinkRequests }>({
  linkRequests: async ({ page }, use) => {
    const catalog = await sheetsStoryServer().client.workbookCatalog();
    const link = catalog.find(entry => entry.libraryId === "linked")?.metadata.sharePoint?.url;
    if (!link) throw new Error("Missing synthetic workbook link in the story catalog");
    const requests: LinkRequests = { link, importPosts: 0, downloads: [] };
    page.on("request", request => {
      if (request.method() === "POST" && new URL(request.url()).pathname === importPath) requests.importPosts++;
    });
    await use(requests);
  },
  seeded: async ({ linkRequests, page }, use) => {
    const server = await startSeededServer({
      distDir: MOCK_DIST_DIR, bundle: { proof: "working-tree" }, productApp: true,
      workbookSync: {
        async withDownload(command, useDownload) {
          linkRequests.downloads.push(command);
          if (command.link.url !== linkRequests.link) throw new Error("Unexpected synthetic workbook link");
          command.signal.throwIfAborted();
          const bytes = new TextEncoder().encode(sourceRows.map(row => row.join(",")).join("\n")).buffer;
          return useDownload({ name: "linked.csv", bytes },
            { signal: command.signal, assertCurrent: () => command.signal.throwIfAborted() });
        },
      },
    });
    try {
      await page.route(url => url.origin !== server.baseUrl, route => route.abort());
      await use(server);
    } finally {
      await server.close();
    }
  },
});

test.use({ actionTimeout: 10_000 });

async function serveFailedSync(page: Page, sample: boolean) {
  const { client } = sheetsStoryServer({ workflows: DESCRIPTORS });
  const compatibility = await client.workbookCompatibility();
  const lookup = compatibility.workflows.find(workflow => workflow.workflowId === "person-lookup");
  expect(lookup).toMatchObject({ requiredWorkbookFields: [], sources: [] });
  expect(lookup).not.toHaveProperty("workbookReference");
  const linked = compatibility.libraries.find(library => library.libraryId === "linked");
  expect(linked?.sheets[0].mappings).toContainEqual(expect.objectContaining({ fieldId: "eid" }));
  const environment = { kind: "installed", profile: "development", ...(sample && { scenario: "everyday" }) };
  await page.route("**/api/v1/environment", route => route.fulfill({ json: environment }));
  await page.route("**/api/v1/workbooks/catalog", async route => route.fulfill({ json: await client.workbookCatalog() }));
  await page.route("**/api/v1/workbooks/compatibility", route => route.fulfill({ json: compatibility }));
  await page.route("**/api/v1/workbooks/types", async route => route.fulfill({ json: await client.workbookTypes() }));
  await page.route("**/api/v1/workbooks/linked", async route => route.fulfill({ json: encodeSavedWorkbook(await client.workbookOpen("linked")) }));
  await page.route("**/api/v1/workbooks/linked/library-actions", route => route.fulfill({ status: 204 }));
  await page.route("**/api/v1/workbooks/linked/library-actions/*", route => route.fulfill({ json: { state: "absent" } }));
}

async function checkSyncFocus(page: Page) {
  const description = page.locator("#dashboard-settings-content .ds-body-scope .ds-page-heading-description");
  const status = description.getByRole("status", { name: "Sync failed", exact: true });
  await expect(page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button", { name: "Spreadsheets", exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(status).toBeFocused();
  await expect(status).toHaveAccessibleDescription(/^Choose a supported workbook \(.+\)$/u);
  await expect(page.locator(".ds-tooltip").filter({ hasText: "Choose a supported workbook" })).toBeInViewport({ ratio: 1 });
  await expect(description).toBeInViewport({ ratio: 1 });
  expect(await status.evaluate(node => {
    const box = node.getBoundingClientRect();
    const clip = node.closest(".ds-page-heading-description")?.getBoundingClientRect();
    const style = getComputedStyle(node);
    return clip && node.matches(":focus-visible") && style.outlineStyle === "solid"
      && style.outlineWidth === "2px" && style.outlineOffset === "1px"
      && box.left >= clip.left + 3 && box.right <= clip.right - 3
      && box.top >= clip.top + 3 && box.bottom <= clip.bottom - 3;
  })).toBe(true);
}

for (const viewport of DESKTOP_VIEWPORTS) {
  for (const mode of ["sample", "editable", "pending"] as const) {
    test(`Tab shows the full failed sync ring and remedy in Settings (${mode}, ${viewport.width}px)`, async ({ dashboard, page }) => {
      await page.setViewportSize(viewport);
      await serveFailedSync(page, mode === "sample");
      await dashboard.open();
      await dashboard.openDataPage("Spreadsheets");
      const row = page.getByRole("listitem", { name: "Hiring tracker.xlsx", exact: true });
      if (mode === "pending") {
        await row.getByRole("button", { name: "Pin Hiring tracker.xlsx" }).press("Enter");
        await expect(row.getByRole("alert")).toContainText("Save not confirmed");
      }
      await row.press("Enter");
      await expect(page.getByRole("region", { name: "Preview" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Pin Hiring tracker.xlsx" })).toHaveCount(mode === "sample" ? 0 : 1);
      await checkSyncFocus(page);
      if (mode === "pending") await expect(page.locator("header [data-notice]")).toBeInViewport({ ratio: 1 });
    });
  }
}

function matches(response: Response, method: string, path: string): boolean {
  return response.request().method() === method && new URL(response.url()).pathname === path;
}

async function importLinkedWorkbook(page: Page, link: string, workbookName = name) {
  await page.getByRole("button", { name: "Import", exact: true }).first().click();
  await page.getByRole("menuitem", { name: /^SharePoint link/u }).click();
  const dialog = page.getByRole("dialog", { name: "Add a SharePoint link", exact: true });
  await dialog.getByRole("textbox", { name: "Workbook link", exact: true }).fill(link);
  await dialog.getByRole("textbox", { name: "Name", exact: true }).fill(workbookName);
  const [response] = await Promise.all([
    page.waitForResponse(reply => matches(reply, "POST", importPath)),
    dialog.getByRole("button", { name: "Add", exact: true }).click(),
  ]);
  expect(response.status()).toBe(201);
  await expect(dialog).toBeHidden();
  return WorkbookImportResultSchema.parse(await response.json()).workbook;
}

async function expectSourceGrid(page: Page) {
  const grid = page.getByRole("region", { name: "Worksheet cells", exact: true });
  await expect(grid.locator('th[scope="col"]')).toHaveText(headers);
  const rows = grid.locator("tbody tr");
  await expect(rows).toHaveCount(data.length);
  for (const [index, cells] of data.entries()) {
    await expect(rows.nth(index).getByRole("cell")).toHaveText([String(index + 1), ...cells]);
  }
}

function expectImportedSheet(sheets: SavedWorkbookWire["workbook"]["sheets"]) {
  expect(sheets).toHaveLength(1);
  const [sheet] = sheets;
  expect(sheet).toMatchObject({ name: "Sheet 1", width: headers.length, headerRow: 2, sourceHeaderRow: 2 });
  expect(sheet.rows.map(row => ({ sourceRow: row.sourceRow, cells: row.cells.map(cell => cell.value) })))
    .toEqual(sourceRows.map((cells, index) => ({ sourceRow: index + 1, cells })));
  expect(sheet.columnBindings).toMatchObject([
    { sourceColumn: 0, sourceHeader: headers[0], fieldId: "fullName" },
    { sourceColumn: 1, sourceHeader: headers[1], fieldId: "eid" },
    { sourceColumn: 2, sourceHeader: headers[2], fieldId: null },
  ]);
  return sheet;
}

async function boxOf(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error("Missing workbook layout");
  return box;
}

async function expectPathInPaneCorner(page: Page) {
  const pane = page.locator("#dashboard-settings-content");
  const trail = pane.getByRole("navigation", { name: "Breadcrumb" });
  const area = await boxOf(pane);
  const path = await boxOf(trail);
  const link = await boxOf(trail.getByRole("button", { name: "Spreadsheets", exact: true }));
  const current = await boxOf(trail.locator('[aria-current="page"]'));
  const heading = await boxOf(pane.locator(".ds-page-heading"));
  const width = await pane.evaluate(node => node.clientWidth);
  expect(Math.abs(link.x - area.x - 28)).toBeLessThanOrEqual(2);
  expect(Math.abs(area.x + width - path.x - path.width - 28)).toBeLessThanOrEqual(2);
  const center = link.y + link.height / 2;
  expect(Math.abs(center - area.y - 28)).toBeLessThanOrEqual(4);
  expect(Math.abs(current.y + current.height / 2 - center)).toBeLessThanOrEqual(1);
  expect(current.x + current.width).toBeLessThanOrEqual(path.x + path.width + 1);
  expect(link.y + link.height).toBeLessThan(heading.y);
  return heading.x - link.x;
}

test("keeps the workbook path in the pane corner and shows a clipped name on hover", async ({ dashboard, page, linkRequests }) => {
  const longName = Array.from({ length: 7 }, () => name).join(" ");
  await page.setViewportSize({ width: 1440, height: 900 });
  await dashboard.open();
  await dashboard.openDataPage("Spreadsheets");
  await importLinkedWorkbook(page, linkRequests.link, longName);
  await page.getByRole("listitem", { name: longName, exact: true }).click();
  await expect(dashboard.pageHeading(longName)).toBeVisible();
  expect(await expectPathInPaneCorner(page)).toBeGreaterThan(100);
  await page.setViewportSize({ width: 1024, height: 720 });
  await expectPathInPaneCorner(page);
  const current = page.getByRole("navigation", { name: "Breadcrumb" }).locator('[aria-current="page"]');
  await expect(current).toHaveText(longName);
  expect(await current.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
  await current.hover();
  await expect(page.getByRole("tooltip")).toHaveText(longName);
});

test("imports a linked workbook and retains its mapping and source positions after reopening", async ({ dashboard, page, linkRequests }) => {
  const { link } = linkRequests;
  await dashboard.open();
  await dashboard.openDataPage("Spreadsheets");
  const imported = await importLinkedWorkbook(page, link);
  const sheet = expectImportedSheet(imported.workbook.sheets);
  const entry = page.getByRole("listitem", { name, exact: true });
  await expect(entry).toHaveCount(1);
  await entry.click();
  await expect(dashboard.pageHeading(name)).toBeVisible();
  await expect(page.getByRole("link", { name: "SharePoint", exact: true })).toHaveAttribute("href", link);
  await expectSourceGrid(page);

  const workbookPath = `/api/v1/workbooks/${encodeURIComponent(imported.libraryId)}`;
  const field = page.getByRole("button", { name: "Employee ID column, Employee ID", exact: true });
  await expect(field).toBeEnabled();
  await field.press("Enter");
  const [save] = await Promise.all([
    page.waitForResponse(reply => matches(reply, "POST", `${workbookPath}/save`)),
    page.getByRole("menuitemradio", { name: /^Alternate key\b/u }).press("Enter"),
  ]);
  expect(save.status()).toBe(200);
  const saved = SavedWorkbookWireSchema.parse(await save.json());
  expect(saved.libraryId).toBe(imported.libraryId);
  expect(saved.version).toBe(imported.version + 1);
  const mapped = page.getByRole("button", { name: "Employee ID column, Alternate key", exact: true });
  await expect(mapped).toBeEnabled();

  await dashboard.open();
  await dashboard.openDataPage("Spreadsheets");
  await expect(entry).toHaveCount(1);
  const [read] = await Promise.all([
    page.waitForResponse(reply => matches(reply, "GET", workbookPath)),
    entry.click(),
  ]);
  expect(read.status()).toBe(200);
  const reopened = SavedWorkbookWireSchema.parse(await read.json());
  expect(reopened).toEqual(saved);
  expect(reopened.workbook.sheets).toEqual([{
    ...sheet,
    columnBindings: sheet.columnBindings?.map((binding, column) => {
      if (column === 1) return { ...binding, fieldId: null, basis: "unmapped" };
      if (column === 2) return { ...binding, fieldId: "eid", basis: "manual" };
      return binding;
    }),
  }]);
  await expect(dashboard.pageHeading(name)).toBeVisible();
  await expect(mapped).toBeEnabled();
  await expectSourceGrid(page);
  expect(linkRequests.importPosts).toBe(1);
  expect(linkRequests.downloads).toMatchObject([{ libraryId: imported.libraryId, link: { url: link } }]);
});
