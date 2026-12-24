import type { Page } from "@playwright/test";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";
import { LONG_RECORD_NAME, UNBROKEN_RECORD_NAME } from "../support/fixtures/dashboard/daily-records-fixture.js";

async function openRecords(page: Page, mount: (story: string) => Promise<unknown>, story: string) {
  await mount(`spreadsheets/records/${story}`);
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

test("keeps the column names and the person's name in view inside 96 records", async ({ mount, page }) => {
  await openRecords(page, mount, "loaded");
  const names = page.locator(".records-person");
  await expect(names).toHaveText(["Synthetic person", "Identified, name unavailable", "Not identified, older evidence", "Identity not verified", "Identity restricted"]);
  await expect(names.last()).toHaveCSS("border-bottom-width", "0px");
  await expect(page.getByRole("row", { name: /Synthetic person, Position 001234/u })).toHaveCount(96);
  await page.locator("main").evaluate(main => { main.scrollTop = 1_800; });
  const head = await place(page, ".records-frame thead th");
  const person = await place(page, ".records-person > span");
  expect(head.top).toBe(0);
  expect(person.top).toBeGreaterThanOrEqual(head.bottom);
  expect(person.top - head.bottom).toBeLessThanOrEqual(12);
});

test("opens the next page at its first rows with the focus on the pager", async ({ mount, page }) => {
  await openRecords(page, mount, "loaded");
  const next = page.getByRole("button", { name: "Next", exact: true });
  await next.press("Enter");
  await expect(page.getByText("101–101 of 101")).toBeVisible();
  await expect(next).toBeFocused();
  const section = await place(page, '[aria-label="Daily records"]');
  expect(section.top).toBeGreaterThanOrEqual(0);
  expect(section.top).toBeLessThan(section.height);
});

test("shows a failed page change without scrolling", async ({ mount, page }) => {
  await openRecords(page, mount, "stale");
  await page.getByRole("button", { name: "Next", exact: true }).press("Enter");
  await expect(page.getByRole("alert")).toContainText("Records changed.");
  await expect(page.getByRole("alert")).toBeInViewport({ ratio: 1 });
});

test("breaks a long name between words and lets the keyboard reach a wide table", async ({ mount, page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await openRecords(page, mount, "long-names");
  const split = await page.locator(".records-person > span").first().evaluate(brokenWords, LONG_RECORD_NAME);
  expect(split).toEqual([]);
  const frame = page.locator(".records-frame");
  await expect(page.getByText(UNBROKEN_RECORD_NAME, { exact: true })).toBeVisible();
  expect(await frame.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
  await page.getByRole("button", { name: / Dates$/u }).click();
  await page.getByRole("menuitemradio", { name: "Last 7 days", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("columnheader", { name: "Day" })).toBeVisible();
  await expect(frame).toHaveRole("region");
  await expect(frame).toHaveAccessibleName("Record rows");
  await page.getByRole("button", { name: "Export", exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(frame).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => frame.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
});

test("keeps the filters, Export and the table in place when Custom date opens", async ({ mount, page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openRecords(page, mount, "loaded");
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
  const overhang = await frame.evaluate(element => -Number.parseFloat(getComputedStyle(element).marginRight));
  expect(overhang).toBe(8);
  expect(Math.round(button.x + button.width)).toBe(Math.round(table.x + table.width - overhang));
  expect(label.y + label.height).toBeLessThanOrEqual(button.y);
});

test("moves the filters and Export below the dates on a narrow window and keeps a typed date that cannot be used", async ({ mount, page }) => {
  await page.setViewportSize({ width: 760, height: 768 });
  await openRecords(page, mount, "loaded");
  await page.getByRole("button", { name: / Dates$/u }).click();
  await page.getByRole("menuitemradio", { name: "Custom date", exact: true }).click();
  const fields = page.getByRole("group", { name: "Custom dates" });
  const workflow = await page.getByRole("button", { name: / Workflow$/u }).boundingBox();
  const dates = await page.getByRole("button", { name: "Custom date Dates" }).boundingBox();
  const custom = await fields.boundingBox();
  const exported = await page.getByRole("button", { name: "Export", exact: true }).boundingBox();
  if (!workflow || !dates || !custom || !exported) throw new Error("the Records toolbar is missing a control");
  expect(Math.round(custom.y)).toBe(Math.round(dates.y));
  expect(custom.x).toBeGreaterThan(dates.x + dates.width);
  expect(workflow.y).toBeGreaterThanOrEqual(dates.y + dates.height);
  expect(Math.round(exported.y)).toBe(Math.round(workflow.y));
  await fields.getByRole("spinbutton").nth(3).click();
  await page.keyboard.type("12012026");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "Select up to 31 consecutive days in order." })).toBeVisible();
  await expect(fields.getByRole("spinbutton").nth(4)).toHaveText("01");
  await fields.getByRole("spinbutton").nth(0).click();
  await page.keyboard.type("12012026");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "Select up to 31 consecutive days in order." })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Custom date Dates" })).toBeVisible();
});

test("shows the pin of an unpinned spreadsheet on hover and focus only", async ({ mount, page }) => {
  await mount("spreadsheets/table/Spreadsheets");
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

test("keeps a tag visible on the row under the pointer", async ({ mount, page }) => {
  await mount("spreadsheets/table/Spreadsheets");
  const row = page.locator('li[aria-label="Onboarding list.xlsx"]');
  await row.hover();
  const fill = (element: Element) => getComputedStyle(element).backgroundColor;
  const tag = row.locator(".sv2-tag").filter({ visible: true }).first();
  await expect.poll(() => row.evaluate(fill)).not.toBe("rgba(0, 0, 0, 0)");
  expect(await tag.evaluate(fill)).not.toBe(await row.evaluate(fill));
});

test("draws the line under a person's last record without a gap", async ({ mount, page }) => {
  await openRecords(page, mount, "loaded");
  await page.mouse.move(1, 1);
  const last = page.locator(".records-frame tbody tr:last-child:not(:first-child) > .ds-table-cell:first-child").first();
  await expect(last).toHaveCSS("border-bottom-left-radius", "0px");
});
