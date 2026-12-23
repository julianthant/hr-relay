import type { Page } from "@playwright/test";
import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";
import { storyOf } from "../support/helpers/dashboard/smoke/story-catalogue.js";
import { CATALOGUE } from "../support/helpers/dashboard/smoke/stories/catalogue.js";

async function mount(page: Page, story: string): Promise<void> {
  await page.goto("/");
  await page.evaluate(id => {
    const mount: unknown = Reflect.get(window, "mount");
    if (typeof mount !== "function") throw new Error("the gallery page exposes no mount function");
    Reflect.apply(mount, window, [{ story: id }]);
  }, story);
}

const name = "Onboarding list.xlsx";
const VIEWPORTS = [...DESKTOP_VIEWPORTS, { width: 1440, height: 900 }] as const;

async function openSampleWorkbookByKeyboard({ page }: { page: Page }) {
  await mount(page, "spreadsheets/catalog/sample");
  const search = page.getByRole("searchbox", { name: "Search spreadsheets" });
  await search.fill("Onboarding");
  const row = page.getByRole("listitem", { name, exact: true });
  await expect(page.getByRole("button", { name: "Import", exact: true })).toHaveCount(0);
  await row.press("Enter");
  await expect(page.getByRole("region", { name: "Preview" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button")).toBeFocused();
  await expect(page.getByText("Read-only", { exact: true })).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(row).toBeFocused();
  await expect(search).toHaveValue("Onboarding");
  await row.press("Enter");
  await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button", { name: "Spreadsheets" }).press("Enter");
  await expect(row).toBeFocused();
}

async function explainFailedSyncByKeyboard({ page }: { page: Page }) {
  await mount(page, "spreadsheets/catalog/sample");
  const row = page.getByRole("listitem", { name: "Hiring tracker.xlsx", exact: true });
  const status = row.getByRole("status", { name: "Sync failed", exact: true });
  await row.focus();
  await page.keyboard.press("Tab");
  await expect(status).toBeFocused();
  await expect(status).toHaveCSS("outline-style", "solid");
  await expect(status).toHaveAccessibleDescription(/Sync did not finish\. Start Sync again\./u);
  await page.keyboard.press("Shift+Tab");
  await expect(row).toBeFocused();
}

async function openInstalledWorkbookByKeyboard({ page }: { page: Page }) {
  await mount(page, "spreadsheets/catalog/loaded");
  await expect(page.getByRole("button", { name: "Import", exact: true })).toBeVisible();
  const row = page.getByRole("listitem", { name, exact: true });
  await row.press("Enter");
  await expect(page.getByRole("region", { name: "Preview" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button")).toBeFocused();
  await expect(page.getByRole("button", { name: `Pin ${name}`, exact: true })).toBeVisible();
  await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button").press("Enter");
  await expect(row).toBeFocused();
}

async function recoverFailedWorkbookOpenByKeyboard({ page }: { page: Page }) {
  await mount(page, "spreadsheets/detail/open-failed");
  const row = page.getByRole("listitem", { name, exact: true });
  await row.press("Enter");
  const failure = page.getByRole("alert");
  await expect(failure).toContainText("This spreadsheet couldn't be opened.");
  const retry = failure.getByRole("button", { name: "Retry", exact: true });
  await expect(retry).toBeFocused();
  await retry.press("Enter");
  await expect(retry).toBeFocused();
  await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button").press("Enter");
  await expect(row).toBeFocused();
}

async function chooseWorksheetByKeyboard(page: Page, story: "loaded" | "sample") {
  await mount(page, `spreadsheets/catalog/${story}`);
  await page.getByRole("listitem", { name, exact: true }).press("Enter");
  const worksheet = page.getByRole("button", { name: "Worksheet", exact: true });
  const search = page.getByRole("searchbox", { name: "Find a worksheet" });
  const list = page.getByRole("list", { name: "Worksheets" });
  await worksheet.press("Enter");
  await search.focus();
  await page.keyboard.press("Escape");
  await expect(list).toHaveCount(0);
  await expect(worksheet).toBeFocused();
  for (const key of ["Enter", "Space"]) {
    const target = key === "Enter" ? "Sheet3" : "Sheet2";
    await page.keyboard.press("Enter");
    await search.focus();
    await page.keyboard.type(target);
    await expect(list.getByRole("button")).toHaveCount(1);
    await list.getByRole("button").focus();
    await page.keyboard.down(key);
    await page.keyboard.down(key);
    await page.keyboard.up(key);
    await expect(list).toHaveCount(0);
    await expect(worksheet).toHaveText(target);
    await expect(worksheet).toBeFocused();
  }
}

async function keepNarrowRowInPlace({ page }: { page: Page }) {
  const id = "spreadsheets/detail/worksheets-narrow";
  await mount(page, id);
  await storyOf(CATALOGUE, id).play?.(page);
  const search = page.getByRole("searchbox", { name: "Search this sheet" });
  const worksheet = page.getByRole("button", { name: "Worksheet", exact: true });
  const columns = page.getByRole("button", { name: /^Columns/u });
  const list = page.getByRole("list", { name: "Worksheets" });
  const boxes = () => Promise.all([search, worksheet, columns].map(control => control.boundingBox()));
  await expect(list).toBeVisible();
  await expect(page.getByRole("searchbox", { name: "Find a worksheet" })).toBeFocused();
  const opened = await boxes();
  await page.keyboard.press("Escape");
  await expect(list).toHaveCount(0);
  await expect(worksheet).toBeFocused();
  expect(opened).toEqual(await boxes());
}

for (const viewport of VIEWPORTS) {
  test.describe(`${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test("opens a sample workbook by keyboard and returns to the filtered row", openSampleWorkbookByKeyboard);
    test("names the failed sync status and exposes its explanation by keyboard", explainFailedSyncByKeyboard);
    test("opens an installed workbook by keyboard and keeps library edits available", openInstalledWorkbookByKeyboard);
    for (const story of ["loaded", "sample"] as const) {
      test(`keeps keyboard focus on the worksheet button after a choice or Escape (${story})`, ({ page }) => chooseWorksheetByKeyboard(page, story));
    }
    test("keeps the narrow row in place while the worksheet list is open", keepNarrowRowInPlace);
    test("announces a failed workbook open and keeps keyboard recovery available after Retry", recoverFailedWorkbookOpenByKeyboard);
  });
}
