import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";
import { mount } from "../support/helpers/dashboard/smoke/gallery-mount.js";
import { LONG_RECORD_NAME, UNBROKEN_RECORD_NAME } from "../support/fixtures/dashboard/daily-records-fixture.js";

async function openRecords(page: Page, story: string) {
  await mount(page, `spreadsheets/records/${story}`);
  await expect(page.getByRole("table", { name: "Daily record worksheet" })).toBeVisible();
}

const place = (page: Page, selector: string) => page.locator(selector).first().evaluate(element => {
  const view = element.closest("main")?.getBoundingClientRect();
  if (!view) throw new Error("the record page has no scroller");
  const { top, bottom } = element.getBoundingClientRect();
  return { top: Math.round(top - view.top), bottom: Math.round(bottom - view.top), height: view.height };
});

function brokenWords(cell: Element, name: string) {
  const text = cell.firstChild;
  if (!(text instanceof Text) || text.data !== name) throw new Error("the Person cell does not hold the name");
  const lines = ({ index, 0: word }: RegExpExecArray) => {
    const range = document.createRange();
    range.setStart(text, index);
    range.setEnd(text, index + word.length);
    return new Set(Array.from(range.getClientRects(), line => line.top)).size;
  };
  return [...name.matchAll(/\S+/gu)].filter(word => lines(word) > 1).map(([word]) => word);
}

async function expectSortButtonEnabled(button: Locator) {
  await expect(button).toBeEnabled();
  await expect(button).toHaveAttribute("aria-disabled", "false");
}

async function expectKeyboardSorting(page: Page) {
  const table = page.getByRole("table", { name: "Daily record worksheet", exact: true });
  const time = table.getByRole("button", { name: "Time", exact: true });
  const arrow = time.locator(".lucide-arrow-down");
  await expect(arrow).toHaveCSS("opacity", "0");
  await time.hover();
  await expect(arrow).toBeVisible();
  await expect(arrow).toHaveCSS("opacity", "1");
  await page.mouse.move(1, 1);
  await expect(arrow).toHaveCSS("opacity", "0");
  await table.getByRole("button", { name: "Result", exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(time).toBeFocused();
  await expect(arrow).toBeVisible();
  await expect(arrow).toHaveCSS("opacity", "1");
  await expectSortButtonEnabled(time);
  await time.press("Enter");
  await expectSortButtonEnabled(time);
  await expect(table.getByRole("columnheader", { name: "Time" })).toHaveAttribute("aria-sort", "descending");
  await expect(time).toBeFocused();
  await expect(time.locator(".lucide-arrow-down")).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(arrow).toHaveCSS("opacity", "1");
  for (const name of ["Person", "Workflow", "Result"]) {
    const heading = table.getByRole("columnheader", { name, exact: true });
    const button = heading.getByRole("button");
    const icon = button.locator("svg");
    for (const direction of ["descending", "ascending", "none"]) {
      await expectSortButtonEnabled(button);
      await button.press("Enter");
      await expectSortButtonEnabled(button);
      await expect(heading).toHaveAttribute("aria-sort", direction);
      await expect(button).toBeFocused();
      await expect(icon).toHaveCSS("opacity", "1");
      await time.focus();
      await expect(icon).toHaveCSS("opacity", direction === "none" ? "0" : "1");
    }
  }
}

for (const width of [1024, 1440]) {
  test(`keeps the Records controls compact and keyboard accessible at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await openRecords(page, "people");
    const workflows = page.getByRole("button", { name: "All workflows Workflow" });
    const toolbar = page.locator(".ds-toolbar-row").first();
    const before = await toolbar.boundingBox();
    await workflows.press("Enter");
    const menu = page.getByRole("menu", { name: "Workflow" });
    await menu.getByRole("menuitemcheckbox", { name: "Separations" }).press("Enter");
    await menu.getByRole("menuitemcheckbox", { name: "Work-Study" }).press("Enter");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "2 workflows Workflow" })).toBeFocused();
    await expect(page.getByText("4 records · 3 people")).toBeVisible();
    expect(await toolbar.boundingBox()).toEqual(before);
    await page.getByRole("button", { name: "Export", exact: true }).press("Enter");
    await expect(page.getByRole("menuitem")).toHaveText(["Separations", "Work-Study"]);
    await page.keyboard.press("Escape");
    await expectKeyboardSorting(page);
  });
}

test("keeps the column names in view and names the person on every one of 96 records", async ({ page }) => {
  await openRecords(page, "loaded");
  await expect(page.locator(".records-person").filter({ hasText: "Synthetic person" })).toHaveCount(96);
  await page.locator("main").evaluate(main => { main.scrollTop = 1_800; });
  const head = await place(page, ".records-frame thead th");
  expect(head.top).toBe(0);
});

test("opens a row as one surface over the full table without moving a column", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openRecords(page, "people");
  const frame = await page.locator(".records-frame").boundingBox();
  const columns = () => page.locator(".records-frame thead th").evaluateAll(cells => cells.map(cell => cell.getBoundingClientRect().x));
  const before = await columns();
  await page.getByRole("button", { name: /^Show evidence for Sample Avery Lin/u }).first().click();
  await expect(page.getByText("Employment record 0", { exact: true })).toBeVisible();
  expect(await columns()).toEqual(before);
  const cells = page.locator("tr[data-open] > *, tr[data-open] + tr > *");
  const paint = await cells.evaluateAll(all => all.map(cell => {
    const { backgroundColor, borderRadius } = getComputedStyle(cell);
    const { left, right } = cell.getBoundingClientRect();
    return { backgroundColor, borderRadius, left, right };
  }));
  expect(new Set(paint.map(({ backgroundColor }) => backgroundColor)).size).toBe(1);
  expect(new Set(paint.map(({ borderRadius }) => borderRadius))).toEqual(new Set(["0px"]));
  if (!frame) throw new Error("the Records page has no table");
  expect(Math.min(...paint.map(({ left }) => left))).toBeCloseTo(frame.x, 0);
  expect(Math.max(...paint.map(({ right }) => right))).toBeCloseTo(frame.x + frame.width, 0);
});

test("keeps every column in place from loading to the rows and to a search", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const columns = () => page.locator(".records-frame thead th").evaluateAll(cells => cells.map(cell => {
    const { x, width } = cell.getBoundingClientRect();
    return { x, width };
  }));
  await mount(page, "spreadsheets/records/loading");
  await expect(page.getByLabel("Loading records", { exact: true })).toBeVisible();
  const loading = await columns();
  expect(loading).toHaveLength(5);
  await openRecords(page, "people");
  expect(await columns()).toEqual(loading);
  await page.getByRole("searchbox", { name: "Search records" }).fill("avery");
  await expect(page.getByText("3 records · 2 people")).toBeVisible();
  expect(await columns()).toEqual(loading);
});

test("opens the next page at its first rows with the focus on the pager", async ({ page }) => {
  await openRecords(page, "loaded");
  const next = page.getByRole("button", { name: "Next", exact: true });
  await next.press("Enter");
  await expect(page.getByText("101–101 of 101")).toBeVisible();
  await expect(next).toBeFocused();
  const section = await place(page, '[aria-label="Daily records"]');
  expect(section.top).toBeGreaterThanOrEqual(0);
  expect(section.top).toBeLessThan(section.height);
});

test("shows a failed page change without scrolling", async ({ page }) => {
  await openRecords(page, "stale");
  await page.getByRole("button", { name: "Next", exact: true }).press("Enter");
  await expect(page.getByRole("alert")).toContainText("Records changed");
  await expect(page.getByRole("alert")).toBeInViewport({ ratio: 1 });
});

test("breaks a long name between words and lets the keyboard reach a wide table", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await openRecords(page, "long-names");
  const split = await page.locator(".records-person > span").first().evaluate(brokenWords, LONG_RECORD_NAME);
  expect(split).toEqual([]);
  const frame = page.locator(".records-frame");
  await expect(page.getByText(UNBROKEN_RECORD_NAME, { exact: true })).toBeVisible();
  expect(await frame.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
  await page.getByRole("button", { name: / Dates$/u }).click();
  await page.getByRole("menuitemradio", { name: "Last 7 days", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator(".records-frame tbody td").filter({ hasText: /^Dec \d+, / }).first()).toBeVisible();
  await expect(frame).toHaveRole("region");
  await expect(frame).toHaveAccessibleName("Record rows");
  await page.getByRole("button", { name: "Export", exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(frame).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => frame.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
});

test("keeps the filters, Export and the table in place when Custom date opens", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openRecords(page, "loaded");
  const exported = page.getByRole("button", { name: "Export", exact: true });
  const frame = page.locator(".records-frame");
  const before = [await exported.boundingBox(), await frame.boundingBox()];
  await page.getByRole("button", { name: / Dates$/u }).click();
  await page.getByRole("menuitemradio", { name: "Custom date", exact: true }).click();
  const start = page.getByRole("group", { name: "Custom dates" }).getByText("Start", { exact: true });
  await expect(start).toBeVisible();
  expect([await exported.boundingBox(), await frame.boundingBox()]).toEqual(before);
  const [button, table] = before;
  const label = await start.boundingBox();
  if (!button || !table || !label) throw new Error("the Records page is missing a control");
  expect(Math.round(button.x + button.width)).toBe(Math.round(table.x + table.width));
  expect(label.y).toBeGreaterThanOrEqual(button.y + button.height);
  expect(label.y + label.height).toBeLessThanOrEqual(table.y);
});

test("keeps the custom dates on their own line between the filters and the table on a narrow window and keeps a typed date that cannot be used", async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 768 });
  await openRecords(page, "loaded");
  await page.getByRole("button", { name: / Dates$/u }).click();
  await page.getByRole("menuitemradio", { name: "Custom date", exact: true }).click();
  const fields = page.getByRole("group", { name: "Custom dates" });
  const workflow = await page.getByRole("button", { name: / Workflow$/u }).boundingBox();
  const dates = await page.getByRole("button", { name: "Custom date Dates" }).boundingBox();
  const custom = await fields.boundingBox();
  const table = await page.locator(".records-frame").boundingBox();
  const exported = await page.getByRole("button", { name: "Export", exact: true }).boundingBox();
  if (!workflow || !dates || !custom || !exported || !table) throw new Error("the Records toolbar is missing a control");
  expect(Math.round(custom.x)).toBe(Math.round(dates.x));
  expect(custom.y).toBeGreaterThanOrEqual(workflow.y + workflow.height);
  expect(custom.y + custom.height).toBeLessThanOrEqual(table.y);
  expect(Math.round(exported.y)).toBe(Math.round(workflow.y));
  await fields.getByRole("spinbutton").nth(3).click();
  await page.keyboard.type("12012026");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "Select up to 31 consecutive days in order" })).toBeVisible();
  await expect(fields.getByRole("spinbutton").nth(4)).toHaveText("01");
  await fields.getByRole("spinbutton").nth(0).click();
  await page.keyboard.type("12012026");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "Select up to 31 consecutive days in order" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Custom date Dates" })).toBeVisible();
});

test("shows the pin of an unpinned spreadsheet on hover and focus only", async ({ page }) => {
  await mount(page, "spreadsheets/table/Spreadsheets");
  const pin = page.getByRole("button", { name: "Pin Onboarding list.xlsx" });
  await page.mouse.move(1, 1);
  await expect(page.getByRole("button", { name: "Unpin Department roster.xlsx" })).toHaveCSS("opacity", "1");
  await expect(pin).toHaveCSS("opacity", "0");
  await page.locator('li[aria-label="Onboarding list.xlsx"]').hover();
  await expect(pin).toHaveCSS("opacity", "1");
  await page.mouse.move(1, 1);
  await expect(pin).toHaveCSS("opacity", "0");
  await pin.focus();
  await expect(pin).toHaveCSS("opacity", "1");
});

test("keeps a tag visible on the row under the pointer", async ({ page }) => {
  await mount(page, "spreadsheets/table/Spreadsheets");
  const row = page.locator('li[aria-label="Onboarding list.xlsx"]');
  await row.hover();
  const fill = (element: Element) => getComputedStyle(element).backgroundColor;
  const tag = row.locator(".sv2-tag").filter({ visible: true }).first();
  await expect.poll(() => row.evaluate(fill)).not.toBe("rgba(0, 0, 0, 0)");
  expect(await tag.evaluate(fill)).not.toBe(await row.evaluate(fill));
});

test("draws the line under a person's last record without a gap", async ({ page }) => {
  await openRecords(page, "loaded");
  await page.mouse.move(1, 1);
  const last = page.locator(".records-frame tbody tr:last-child:not(:first-child) > .ds-table-cell:first-child").first();
  await expect(last).toHaveCSS("border-bottom-left-radius", "0px");
});
