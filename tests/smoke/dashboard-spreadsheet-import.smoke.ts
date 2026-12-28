import type { Locator, Page, Route } from "@playwright/test";
import { failMappingReadback, mappingFocusCsv, selectFilteredRows } from "../support/fixtures/dashboard/spreadsheet-focus-fixtures.js";
import { DESKTOP_VIEWPORTS, type DashboardPage } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, SEEDED_PREFERENCE_WRITE, test } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";

test.use({ actionTimeout: 10_000, scenario: "live-lifecycle" });

test("imports both CSV sizes, opens their saved rows, and picks both as run references", async ({ dashboard, page, failures }) => {
  failures.allow(SEEDED_PREFERENCE_WRITE, "The seeded server does not implement the selected workflow preference.");
  await page.route("**/api/v1/environment", route => route.fulfill({ json: { kind: "installed", profile: "development" } }));
  await dashboard.open();
  await dashboard.openDataPage("Spreadsheets");
  await expect(page.getByText("No spreadsheets yet", { exact: true })).toBeVisible();

  const file = page.locator('input[type="file"][aria-label="Spreadsheet file"]').first();
  const inputs = [
    { name: "Small smoke roster", rows: 3, windowed: false },
    { name: "Large smoke roster", rows: 5_000, windowed: true },
  ];
  for (const { name, rows, windowed } of inputs) await test.step(`Import and open the ${rows}-row CSV`, async () => {
    await importRoster(page, dashboard, file, { name, rows, windowed });
  }, { timeout: 45_000 });

  await page.getByRole("button", { name: /^(Back to dashboard|Close settings)$/u }).click();
  const checks = dashboard.dialog.getByRole("region", { name: "References" });
  for (const { name } of inputs) await test.step(`Pick ${name} as a reference`, async () => {
    await dashboard.openStartDialog();
    await dashboard.dialog.getByRole("navigation", { name: "Workflow" }).getByRole("button", { name: "Person Lookup", exact: true }).click();
    await checks.getByRole("button", { name: "Add spreadsheet" }).click();
    await page.getByRole("searchbox", { name: "Find a spreadsheet" }).fill(name);
    await page.getByRole("menuitem", { name: new RegExp(name, "u") }).click();
    await expect(checks.getByRole("button", { name: `Remove ${name}` })).toBeVisible();
    await expect(checks.getByRole("button", { name: new RegExp(`${name} worksheets, (?!none chosen)`, "u") })).toBeEnabled();
    await dashboard.dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dashboard.dialog).toBeHidden();
  }, { timeout: 20_000 });
});

async function saveRoster(page: Page) {
  const save = page.getByRole("button", { name: "Add to library", exact: true });
  await expect(save).toBeEnabled();
  const release = Promise.withResolvers<void>();
  const importPath = (url: URL) => url.pathname === "/api/v1/workbooks/import";
  let posts = 0;
  const holdImport = async (route: Route) => {
    if (route.request().method() !== "POST") {
      await route.fallback();
      return;
    }
    posts++;
    await release.promise;
    await route.continue();
  };
  await page.route(importPath, holdImport);
  try {
    const imported = page.locator('[data-slot="toast-title"]').filter({ hasText: /^Spreadsheet imported$/u });
    await expect(imported).toBeHidden();
    await save.click();
    await expect.poll(() => posts, { message: "The local CSV reached the workbook import route" }).toBe(1);
    await expect(save).toBeDisabled();
    await expect(page.getByRole("button", { name: "Discard", exact: true })).toBeDisabled();
    const trail = page.getByRole("navigation", { name: "Breadcrumb" });
    await expect(trail.getByRole("button", { name: "Back", exact: true })).toBeDisabled();
    await expect(trail.getByRole("button", { name: "Spreadsheets", exact: true })).toBeDisabled();
    await expect(page.getByText("Spreadsheet imported", { exact: true })).toBeHidden();
    release.resolve();
    await expect(save).toBeHidden();
    await expect(imported).toBeVisible();
    expect(posts, "Exactly one POST added the roster to the library").toBe(1);
  } finally {
    release.resolve();
    await page.unroute(importPath, holdImport);
  }
}

async function importRoster(page: Page, dashboard: DashboardPage, file: Locator, { name, rows, windowed }: { name: string; rows: number; windowed: boolean }) {
  const firstEid = 10_000_001;
  const lastEid = String(firstEid + rows - 1);
  const csv = ["Employee ID", ...Array.from({ length: rows }, (_, index) => String(firstEid + index))].join("\n");
  await page.getByRole("button", { name: "Import", exact: true }).first().click();
  await expect(page.getByRole("menuitem", { name: /From this computer/u })).toBeVisible();
  await page.keyboard.press("Escape");
  await file.setInputFiles({ name: `${name}.csv`, mimeType: "text/csv", buffer: Buffer.from(csv) });
  await expect(page.getByRole("textbox", { name: "Name", exact: true })).toHaveValue(name);
  const current = page.getByRole("navigation", { name: "Breadcrumb" }).locator('[aria-current="page"]');
  await expect(current).toHaveText(name);
  const longName = name.repeat(12);
  const input = page.getByRole("textbox", { name: "Name", exact: true });
  await input.fill(longName);
  await expect(current).toHaveText(longName);
  await expect(current).toHaveCSS("text-overflow", "ellipsis");
  expect(await current.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
  await input.fill(name);
  await expect(page.getByRole("button", { name: "Add to library", exact: true })).toBeVisible();
  await expect(page.getByRole("listitem", { name, exact: true })).toHaveCount(0);

  await saveRoster(page);
  const entry = page.getByRole("listitem", { name, exact: true });
  await expect(entry).toHaveCount(1);
  await entry.click();
  await expect(dashboard.pageHeading(name)).toBeVisible();
  if (windowed) {
    const table = page.getByRole("region", { name: "Preview", exact: true }).getByRole("table");
    await expect(table).toHaveAttribute("aria-rowcount", String(rows + 1));
    await expect(table.getByRole("cell", { name: String(firstEid), exact: true })).toBeVisible();
    expect(await table.locator("tr").count()).toBeLessThan(100);
  } else {
    await expect(page.getByRole("row")).toHaveCount(rows + 1);
  }
  await page.getByRole("searchbox", { name: "Search this sheet" }).fill(lastEid);
  await expect(page.getByRole("cell", { name: lastEid, exact: true })).toBeVisible();
  await expect(page.getByRole("row")).toHaveCount(2);
  await page.getByRole("button", { name: "Spreadsheets", exact: true }).click();
  await expect(dashboard.pageHeading("Spreadsheets")).toBeVisible();
}

async function openMappingWorkbook(page: Page, dashboard: DashboardPage, name: string, wide: boolean) {
  await page.route("**/api/v1/environment", route => route.fulfill({ json: { kind: "installed", profile: "development" } }));
  await dashboard.open();
  await dashboard.openDataPage("Spreadsheets");
  const input = page.locator('input[type="file"][aria-label="Spreadsheet file"]').first();
  await input.setInputFiles({ name: `${name}.csv`, mimeType: "text/csv", buffer: Buffer.from(mappingFocusCsv(wide)) });
  await expect(page.getByRole("textbox", { name: "Name", exact: true })).toHaveValue(name);
  const field = page.getByRole("button", { name: "Employee ID column, Employee ID", exact: true });
  const entry = page.getByRole("listitem", { name, exact: true });
  await expect(field).toBeEnabled();
  await saveRoster(page);
  await expect(entry).toHaveCount(1);
  await entry.click();
  await expect(field).toBeEnabled();
  return field;
}

async function holdMappingRequest(page: Page, matches: (url: URL) => boolean) {
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(matches, async route => {
    arrived.resolve();
    await release.promise;
    await route.continue();
  }, { times: 1 });
  return { arrived: arrived.promise, release: release.resolve };
}

const compatibility = (url: URL) => url.pathname === "/api/v1/workbooks/compatibility";
const mappingSave = (url: URL) => /^\/api\/v1\/workbooks\/[^/]+\/save$/u.test(url.pathname);
const gridPosition = (grid: Locator) => grid.evaluate(element => ({ left: element.scrollLeft, top: element.scrollTop }));

async function selectMappingCell(grid: Locator, selected: Locator, wide: boolean) {
  if (wide) await grid.evaluate(element => { element.scrollTo(8_000, 1_040); });
  await expect(selected).toBeInViewport();
  await selected.click();
  await expect(grid).toBeFocused();
  await expect(selected).toHaveAttribute("data-selected", "true");
  await expect(grid.locator('td[data-selected]')).toHaveCount(1);
  const before = await gridPosition(grid);
  if (wide) {
    expect(before.left).toBeGreaterThan(0);
    expect(before.top).toBeGreaterThan(0);
  }
  return before;
}

test("keeps the keyboard mapping trigger focused and inert through compatibility refresh", async ({ dashboard, page }) => {
  const field = await openMappingWorkbook(page, dashboard, "Keyboard mapping", false);
  const refresh = await holdMappingRequest(page, compatibility);
  const updated = page.getByRole("button", { name: "Employee ID column, Alternate key", exact: true });
  try {
    await field.press("Enter");
    await page.getByRole("menuitemradio", { name: /^Alternate key\b/u }).press("Enter");
    await refresh.arrived;
    await expect(updated).toBeFocused();
    await expect(updated).toBeDisabled();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menuitemradio")).toHaveCount(0);
  } finally {
    refresh.release();
  }
  await expect(updated).toBeEnabled();
  await expect(updated).toBeFocused();
});

for (const wide of [false, true]) test(`preserves pointer selection and focus through a successful mapping save (windowed: ${wide})`, async ({ dashboard, page }) => {
  const field = await openMappingWorkbook(page, dashboard, wide ? "Wide mapping" : "Small mapping", wide);
  const grid = page.getByRole("region", { name: "Worksheet cells", exact: true });
  const selected = grid.getByRole("cell", { name: wide ? "Cell 40 x 52" : "10000001", exact: true });
  const updated = page.getByRole("button", { name: "Employee ID column, Alternate key", exact: true });
  await page.getByRole("searchbox", { name: "Search this sheet" }).click();
  await page.keyboard.press("Tab");
  await expect(grid).toBeFocused();
  const refresh = await holdMappingRequest(page, compatibility);
  const save = await holdMappingRequest(page, mappingSave);
  let before: Awaited<ReturnType<typeof gridPosition>>;
  try {
    await field.click();
    await page.getByRole("menuitemradio", { name: /^Alternate key\b/u }).click();
    await save.arrived;
    before = await selectMappingCell(grid, selected, wide);
    save.release();
    await refresh.arrived;
    await expect(updated).toBeDisabled();
    await expect(grid).toBeFocused();
    expect(await gridPosition(grid)).toEqual(before);
  } finally {
    save.release();
    refresh.release();
  }
  await expect(updated).toBeEnabled();
  await expect(grid).toBeFocused();
  expect(await gridPosition(grid)).toEqual(before);
  await expect(selected).toHaveAttribute("data-selected", "true");
  await expect(selected).toBeInViewport();
  await expect(grid.locator('td[data-selected]')).toHaveCount(1);
  await updated.click();
  await expect(grid.getByRole("columnheader", { name: "Alternate key", exact: true })).toBeInViewport();
});

test("focuses Reload when a keyboard mapping loses its save reply and readback", async ({ dashboard, page, failures }) => {
  const field = await openMappingWorkbook(page, dashboard, "Unconfirmed keyboard mapping", false);
  const failure = await failMappingReadback(page, (pattern, reason) => failures.allow(pattern, reason));
  const updated = page.getByRole("button", { name: "Employee ID column, Alternate key", exact: true });
  const reload = page.getByRole("button", { name: "Reload columns", exact: true });
  try {
    await field.press("Enter");
    await page.getByRole("menuitemradio", { name: /^Alternate key\b/u }).press("Enter");
    expect(await failure.readback).toBe(200);
    await expect(updated).toBeFocused();
  } finally {
    failure.release();
  }
  await expect(updated).toHaveCount(0);
  await expect(page.getByRole("alert").getByText(/Save not confirmed/u)).toBeVisible();
  await expect(reload).toBeEnabled();
  await expect(reload).toBeInViewport();
  await expect(reload).toBeFocused();
  await expect(reload).toHaveCSS("outline-style", "solid");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Column save confirmed", { exact: true })).toBeVisible();
  await expect(reload).toHaveCount(0);
  await expect(updated).toBeEnabled();
  await expect(page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button", { name: "Spreadsheets", exact: true })).toBeFocused();
});

for (const { wide, moveToSearch } of [
  { wide: false, moveToSearch: false },
  { wide: true, moveToSearch: false },
  { wide: false, moveToSearch: true },
]) test(`preserves pointer selection on failed readback (windowed: ${wide}, moved to search: ${moveToSearch})`, async ({ dashboard, page, failures }) => {
  const field = await openMappingWorkbook(page, dashboard, wide ? "Unconfirmed wide mapping" : "Unconfirmed small mapping", wide);
  const failure = await failMappingReadback(page, (pattern, reason) => failures.allow(pattern, reason));
  const grid = page.getByRole("region", { name: "Worksheet cells", exact: true });
  const selected = grid.getByRole("cell", { name: wide ? "Cell 40 x 52" : "10000001", exact: true });
  const search = page.getByRole("searchbox", { name: "Search this sheet" });
  const focused = moveToSearch ? search : grid;
  let before: Awaited<ReturnType<typeof gridPosition>>;
  try {
    await field.press("Enter");
    await page.getByRole("menuitemradio", { name: /^Alternate key\b/u }).press("Enter");
    expect(await failure.readback).toBe(200);
    before = await selectMappingCell(grid, selected, wide);
    if (moveToSearch) await search.click();
    await expect(focused).toBeFocused();
  } finally {
    failure.release();
  }
  const reload = page.getByRole("button", { name: "Reload columns", exact: true });
  await expect(reload).toBeEnabled();
  await expect(reload).not.toBeFocused();
  await expect(focused).toBeFocused();
  expect(await gridPosition(grid)).toEqual(before);
  await expect(selected).toHaveAttribute("data-selected", "true");
  await expect(selected).toBeInViewport();
  await expect(grid.locator('td[data-selected]')).toHaveCount(1);
});

test("keeps worksheet keyboard focus and the range anchor after wheel scrolling", async ({ dashboard, page }) => {
  const field = await openMappingWorkbook(page, dashboard, "Wheel selection", true);
  const grid = page.getByRole("region", { name: "Worksheet cells" });
  await page.getByRole("searchbox", { name: "Search this sheet" }).click();
  await page.keyboard.press("Tab");
  await expect(grid).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Shift+ArrowDown");
  await expect(grid.locator('[data-cell="1:0"]')).toBeFocused();
  await grid.hover();
  await page.mouse.wheel(0, 1000);
  await expect(grid.locator("[data-selected]")).toHaveCount(0);
  await expect(grid).toBeFocused();
  await expect(grid).toHaveAttribute("tabindex", "0");
  await page.keyboard.press("Shift+ArrowRight");
  await expect(grid.locator('[data-cell="1:1"]')).toBeFocused();
  const announcement = page.getByRole("region", { name: "Preview", exact: true }).locator('[aria-live="polite"]');
  await expect(announcement).toHaveText("A1 to B2 selected");
  await page.mouse.wheel(0, 1000);
  await expect(grid.locator("[data-selected]")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(announcement).toBeEmpty();
  await expect(page.getByRole("button", { name: "Copy", exact: true })).toHaveCount(0);
  await expect(grid).toBeFocused();
  for (const label of ["Email", "Legal name", "Lived name"]) {
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: `${label} column, not mapped`, exact: true })).toBeFocused();
  }
  await page.keyboard.press("Tab");
  await expect(field).toBeFocused();
});

for (const viewport of DESKTOP_VIEWPORTS) test(`selects filtered source rows by keyboard at ${viewport.width}px`, async ({ dashboard, page }) => {
  await page.setViewportSize(viewport);
  await openMappingWorkbook(page, dashboard, "Filtered selection", true);
  await selectFilteredRows(page);
});
