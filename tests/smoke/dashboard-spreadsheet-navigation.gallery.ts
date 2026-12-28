import type { Locator, Page } from "@playwright/test";
import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";
import { storyOf } from "../support/helpers/dashboard/smoke/story-catalogue.js";
import { CATALOGUE } from "../support/helpers/dashboard/smoke/stories/catalogue.js";
import { expectCardEdge, expectHireOptions } from "./card-control-checks.js";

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
  await expect(page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button", { name: "Spreadsheets", exact: true })).toBeFocused();
  const trail = page.getByRole("navigation", { name: "Breadcrumb" });
  await expect(trail.locator('[aria-current="page"]')).toHaveText(name);
  await expect(trail.getByRole("button", { name: "Forward" })).toBeDisabled();
  await page.keyboard.press("Shift+Tab");
  await expect(trail.getByRole("button", { name: "Back", exact: true })).toBeFocused();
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
  await expect(status).toHaveAccessibleDescription(/^Choose a supported workbook \(.+\)$/u);
  await page.keyboard.press("Shift+Tab");
  await expect(row).toBeFocused();
}

async function openInstalledWorkbookByKeyboard({ page }: { page: Page }) {
  await mount(page, "spreadsheets/catalog/loaded");
  await expect(page.getByRole("button", { name: "Import", exact: true })).toBeVisible();
  const row = page.getByRole("listitem", { name, exact: true });
  await row.press("Enter");
  await expect(page.getByRole("region", { name: "Preview" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button", { name: "Spreadsheets", exact: true })).toBeFocused();
  await expect(page.getByRole("button", { name: `Pin ${name}`, exact: true })).toBeVisible();
  await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button", { name: "Spreadsheets", exact: true }).press("Enter");
  await expect(row).toBeFocused();
}

async function standsInTheMiddle(page: Page, story: string) {
  await mount(page, story);
  if (story === "spreadsheets/detail/open-failed") await page.getByRole("listitem", { name, exact: true }).press("Enter");
  const failure = page.getByRole("alert");
  await expect(failure.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
  const area = await failure.boundingBox();
  const content = await failure.locator("> :first-child").boundingBox();
  const height = page.viewportSize()?.height;
  if (area === null || content === null || height === undefined) throw new Error("the failure notice has no place on the page");
  expect(area.height).toBeGreaterThan(height / 2);
  expect(content.width).toBeLessThan(area.width / 2);
  expect(Math.abs(area.x + area.width / 2 - content.x - content.width / 2)).toBeLessThanOrEqual(1);
  expect(Math.abs(area.y + area.height / 2 - content.y - content.height / 2)).toBeLessThanOrEqual(1);
}

async function recoverFailedWorkbookOpenByKeyboard({ page }: { page: Page }) {
  await mount(page, "spreadsheets/detail/open-failed");
  const row = page.getByRole("listitem", { name, exact: true });
  await row.press("Enter");
  const failure = page.getByRole("alert");
  await expect(failure).toContainText("Could not open this spreadsheet");
  const retry = failure.getByRole("button", { name: "Retry", exact: true });
  await expect(retry).toBeFocused();
  await retry.press("Enter");
  await expect(retry).toBeFocused();
  await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button", { name: "Spreadsheets", exact: true }).press("Enter");
  await expect(row).toBeFocused();
}

async function chooseWorksheetByKeyboard(page: Page, story: "loaded" | "sample") {
  await mount(page, `spreadsheets/catalog/${story}`);
  await page.getByRole("listitem", { name, exact: true }).press("Enter");
  const worksheet = page.getByRole("button", { name: "Worksheet", exact: true });
  const list = page.getByRole("menu", { name: "Worksheets" });
  const row = (target: string) => list.getByRole("menuitemradio", { name: target });
  for (const key of ["Enter", "Space", "ArrowDown"]) {
    await worksheet.press(key);
    await expect(row("Sheet1")).toBeFocused();
    await expect(row("Sheet1")).toBeChecked();
    await expect(page.getByRole("searchbox", { name: "Find a worksheet" })).toHaveCount(0);
    await page.keyboard.press("ArrowUp");
    await expect(row("Sheet3")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(list).toHaveCount(0);
    await expect(worksheet).toBeFocused();
  }
  for (const key of ["Enter", "Space"]) {
    const target = key === "Enter" ? "Sheet3" : "Sheet2";
    await page.keyboard.press("Enter");
    await expect(row("Sheet1")).toBeFocused();
    if (key === "Enter") await page.keyboard.type(target);
    else await page.keyboard.press("ArrowDown");
    await expect(row(target)).toBeFocused();
    await page.keyboard.down(key);
    await page.keyboard.down(key);
    await page.keyboard.up(key);
    await expect(list).toHaveCount(0);
    await expect(worksheet).toHaveText(target);
    await expect(worksheet).toBeFocused();
  }
}

async function findWorksheetByKeyboard({ page }: { page: Page }) {
  const id = "spreadsheets/detail/worksheets-many";
  await mount(page, id);
  await storyOf(CATALOGUE, id).play?.(page);
  const worksheet = page.getByRole("button", { name: "Worksheet", exact: true });
  const list = page.getByRole("menu", { name: "Worksheets" });
  const find = page.getByRole("searchbox", { name: "Find a worksheet" });
  const rows = list.getByRole("menuitemradio");
  await worksheet.press("Enter");
  await expect(find).toBeFocused();
  await expect(rows).toHaveCount(20);
  await page.keyboard.type("Sheet17");
  await expect(rows).toHaveCount(1);
  await page.keyboard.press("ArrowDown");
  await expect(rows).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(find).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(list).toHaveCount(0);
  await expect(worksheet).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(find).toHaveValue("");
  await page.keyboard.type("Sheet17");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(list).toHaveCount(0);
  await expect(worksheet).toHaveText("Sheet17");
  await expect(worksheet).toBeFocused();
  await worksheet.click();
  await expect(find).toBeFocused();
  await page.getByRole("heading", { name, exact: true }).click();
  await expect(list).toHaveCount(0);
  await expect(worksheet).toBeFocused();
  await worksheet.click();
  await expect(find).toBeFocused();
  const search = page.getByRole("searchbox", { name: "Search this sheet" });
  await search.click();
  await expect(list).toHaveCount(0);
  await expect(search).toBeFocused();
}

const FLOATING = [
  { story: "worksheets", role: "menu", opener: "Worksheet" },
  { story: "worksheets-many", role: "menu", opener: "Worksheet" },
  { story: "worksheets-narrow", role: "menu", opener: "Worksheet" },
  { story: "columns", role: "dialog", opener: /^Columns/u },
] as const;

function placesOf(page: Page) {
  return page.getByRole("region", { name: "Preview" }).evaluate(preview => [document.documentElement, preview, ...preview.querySelectorAll("div, input, button, table, th, td")].map(node => {
    const { x, y, width, height } = node.getBoundingClientRect();
    return [node.tagName, x, y, width, height, node.scrollHeight];
  }));
}

async function expectPopupFits(page: Page, button: Locator, popup: Locator) {
  const anchor = await button.boundingBox();
  const view = page.viewportSize();
  if (anchor === null || view === null) throw new Error("the opener and the window have no size");
  await expect.poll(async () => {
    const box = await popup.boundingBox();
    return box !== null && box.y >= anchor.y + anchor.height && box.width >= Math.floor(anchor.width)
      && box.x >= 0 && box.x + box.width <= view.width && box.y + box.height <= view.height;
  }).toBe(true);
}

async function keepSheetInPlace(page: Page, { story, role, opener }: typeof FLOATING[number]) {
  const id = `spreadsheets/detail/${story}`;
  await mount(page, id);
  await storyOf(CATALOGUE, id).play?.(page);
  const popup = page.getByRole(role);
  const button = page.getByRole("button", { name: opener, exact: true });
  const places = () => placesOf(page);
  if (story === "worksheets-many") await button.press("Enter");
  await expect(popup).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(popup).toHaveCount(0);
  await expect(button).toBeFocused();
  const closed = await places();
  await page.keyboard.press("Enter");
  await expect(popup).toBeVisible();
  expect(await places()).toEqual(closed);
  await expectPopupFits(page, button, popup);
  if (story === "worksheets-many") {
    const width = () => popup.evaluate((node: HTMLElement) => node.offsetWidth);
    const before = await width();
    await page.keyboard.type("Sheet17");
    await expect(popup.getByRole("menuitemradio")).toHaveCount(1);
    expect(await places()).toEqual(closed);
    expect(await width()).toBe(before);
  }
  await page.keyboard.press("Escape");
  await expect(popup).toHaveCount(0);
  expect(await places()).toEqual(closed);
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
    test("returns to Back when Escape keeps unsaved columns", async ({ page }) => {
      const id = "spreadsheets/interactions/back-unsaved";
      await mount(page, id);
      await storyOf(CATALOGUE, id).play?.(page);
      await expect(page.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button", { name: "Spreadsheets", exact: true })).toBeFocused();
      await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button", { name: "Back", exact: true }).press("Enter");
      await expect(page.getByRole("dialog", { name: "Discard unsaved column edits?" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Employee ID column, Employee ID", exact: true })).toBeVisible();
    });
    test("finds a worksheet by keyboard and gives focus back when the list closes", findWorksheetByKeyboard);
    for (const floating of FLOATING) {
      test(`moves nothing on the page when the list opens, filters or closes (${floating.story})`, ({ page }) => keepSheetInPlace(page, floating));
    }
    for (const story of ["spreadsheets/catalog/error", "spreadsheets/detail/open-failed"]) {
      test(`shows what could not be loaded in the middle of the page (${story})`, ({ page }) => standsInTheMiddle(page, story));
    }
    test("announces a failed workbook open and keeps keyboard recovery available after Retry", recoverFailedWorkbookOpenByKeyboard);
  });
}

test("keeps the card edge around search and pickers through hover and opening", async ({ page }) => {
  await mount(page, "spreadsheets/catalog/loaded");
  const search = page.getByRole("searchbox", { name: "Search spreadsheets" });
  const pill = page.locator('[data-slot="search-field-group"]').filter({ has: search });
  await expectCardEdge(pill);
  await search.hover();
  await expectCardEdge(pill);
  await search.click();
  await expectCardEdge(pill);
  await expect(pill).toHaveCSS("outline-style", "none");
  await search.press("ArrowRight");
  await expect(pill).toHaveCSS("outline-width", "2px");
  await expect(pill).toHaveCSS("outline-style", "solid");
  await expectCardEdge(pill);
  const tags = page.getByRole("button", { name: "Filter by tag" });
  await expectCardEdge(tags);
  await tags.hover();
  await expectCardEdge(tags);
  await tags.click();
  await expect(page.getByRole("searchbox", { name: "Find a tag" })).toBeVisible();
  await expectCardEdge(tags);
  await mount(page, "explorer/load/ready");
  const workflow = page.getByRole("combobox", { name: "Explorer workflow" });
  await expectCardEdge(workflow);
  await workflow.hover();
  await expectCardEdge(workflow);
  await workflow.click();
  await expect(page.getByRole("listbox")).toBeVisible();
  await expectCardEdge(workflow);
});

test("Hire keeps full step names on one line across four Run options columns", async ({ page }) => {
  await mount(page, "explorer/load/ready");
  const options = page.getByRole("region", { name: "Run options" });
  await expectHireOptions(options);
});
