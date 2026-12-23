import type { Page } from "@playwright/test";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";
import { LONG_RECORD_NAME, UNBROKEN_RECORD_NAME } from "../support/fixtures/dashboard/daily-records-fixture.js";

async function openRecords(page: Page, mount: (story: string) => Promise<unknown>, story: string) {
  await mount(`spreadsheets/records/${story}`);
  await page.getByRole("radio", { name: "References" }).press("ArrowRight");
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
  await expect(page.locator(".records-group").first()).toHaveText(/^Synthetic person96 records$/u);
  await page.locator("main").evaluate(main => { main.scrollTop = 1_800; });
  const head = await place(page, ".records-frame thead th");
  const person = await place(page, ".records-group th");
  expect(head.top).toBe(0);
  expect(Math.abs(person.top - head.bottom)).toBeLessThanOrEqual(1);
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
  const split = await page.locator(".records-frame tbody td:nth-child(2)").first().evaluate(brokenWords, LONG_RECORD_NAME);
  expect(split).toEqual([]);
  const frame = page.locator(".records-frame");
  await expect(page.getByText(UNBROKEN_RECORD_NAME, { exact: true })).toBeVisible();
  expect(await frame.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
  await page.getByRole("button", { name: /^Dates:/u }).click();
  await page.getByRole("button", { name: "Last 7 days", exact: true }).click();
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

test("draws the date menu as one column and previews a range from its first day", async ({ mount, page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await openRecords(page, mount, "loaded");
  const dates = page.getByRole("button", { name: /^Dates:/u });
  await dates.click();
  const menu = page.getByRole("dialog", { name: "Choose record dates" });
  const day = (date: string) => menu.locator(`[role="button"][aria-label*="${date}, 2026"]`);
  const list = await menu.locator("ul").boundingBox();
  const grid = await menu.getByRole("grid").boundingBox();
  if (!list || !grid) throw new Error("the date menu has no shortcut list or month");
  expect(list.y + list.height).toBeLessThanOrEqual(grid.y);
  expect(Math.round(list.width)).toBe(Math.round(grid.width));
  await expect(menu).toBeInViewport({ ratio: 1 });
  await expect(day("November 30")).toHaveCount(1);
  await expect(day("November 30")).toBeHidden();
  await expect(day("December 22")).toBeVisible();
  await day("December 9").click();
  await day("December 12").hover();
  await expect(day("December 9")).toHaveAttribute("data-selection-start", "true");
  await expect(day("December 11")).toHaveAttribute("data-selected", "true");
  await expect(day("December 12")).toHaveAttribute("data-selection-end", "true");
  await day("December 12").click();
  await expect(menu).toBeHidden();
  await expect(dates).toHaveText("Dec 9 – 12, 2026");
});
