import { expect, type Page, type Route } from "@playwright/test";

export function mappingFocusCsv(wide: boolean): string {
  const extraColumns = wide ? 78 : 0;
  const headers = ["Employee ID", "Alternate key", ...Array.from({ length: extraColumns }, (_, column) => `Column ${column + 3}`)];
  const rows = Array.from({ length: wide ? 60 : 2 }, (_, row) => [
    String(10_000_001 + row), `10-${String(101 + row).padStart(6, "0")}`,
    ...Array.from({ length: extraColumns }, (_, column) => `Cell ${row + 1} x ${column + 3}`),
  ]);
  return [headers, ...rows].map(row => row.join(",")).join("\n");
}

export async function failMappingReadback(page: Page, allow: (pattern: RegExp, reason: string) => void) {
  const release = Promise.withResolvers<void>();
  const readback = Promise.withResolvers<number>();
  await page.route(url => /^\/api\/v1\/workbooks\/[^/]+\/save$/u.test(url.pathname), async save => {
    if (save.request().method() !== "POST") return save.fallback();
    const url = save.request().url();
    const workbookUrl = url.slice(0, -"/save".length);
    const escaped = workbookUrl.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    allow(new RegExp(`^(?:requestfailed: ${escaped}/save net::ERR_FAILED|console: Failed to load resource: net::ERR_FAILED ${escaped}/save)$`, "u"),
      "The synthetic mapping save loses its reply after committing.");
    allow(new RegExp(`^(?:http 503: GET |console: Failed to load resource: the server responded with a status of 503 \\(Service Unavailable\\) )${escaped}$`, "u"),
      "The synthetic readback returns a terminal 503 for this workbook.");
    const saved = await save.fetch();
    await page.route(workbookUrl, async read => {
      readback.resolve(saved.status());
      await release.promise;
      await read.fulfill({ status: 503, json: {} });
    }, { times: 1 });
    await save.abort("failed");
  });
  return { readback: readback.promise, release: release.resolve };
}

export async function selectFilteredRows(page: Page) {
  const search = page.getByRole("searchbox", { name: "Search this sheet" });
  const grid = page.getByRole("region", { name: "Worksheet cells" });
  const rows = mappingFocusCsv(true).split("\n");
  const source = (row: number) => rows[row].split(",")[0];
  await search.fill("2 x");
  await expect(grid.locator('[data-cell="0:0"]')).toHaveText(source(2));
  await search.press("Tab");
  const clear = page.locator(".ds-search-field").filter({ has: search }).getByRole("button", { name: "Clear search", exact: true });
  await expect(clear).toBeFocused();
  await clear.press("Tab");
  await expect(grid).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Shift+ArrowDown");
  const active = grid.locator('[data-cell="1:0"]');
  await expect(active).toBeFocused();
  await expect(active).toBeInViewport();
  await expect(grid.locator("td[data-selected]")).toHaveText([source(2), source(12)]);
  await expect(page.locator('section[aria-label="Preview"] [aria-live="polite"]')).toHaveText("A2 to A12 selected");
  await expect(page.getByRole("button", { name: "Copy", exact: true })).toBeEnabled();
  await search.clear();
  await expect(grid.locator("td[data-selected]")).toHaveCount(0);
}

export async function saveRoster(page: Page) {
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
