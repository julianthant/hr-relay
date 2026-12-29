import type { Page } from "@playwright/test";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";
import { LONG_RECORD_NAME, UNBROKEN_RECORD_NAME } from "../support/fixtures/dashboard/daily-records-fixture.js";

async function mountStory(page: Page, story: string): Promise<void> {
  await page.goto("/");
  await page.evaluate(id => {
    const mount: unknown = Reflect.get(window, "mount");
    if (typeof mount !== "function") throw new Error("The gallery has no mount function");
    Reflect.apply(mount, window, [{ story: id }]);
  }, story);
}

async function openRecords(page: Page, story: string) {
  await mountStory(page, `spreadsheets/records/${story}`);
  await expect(page.getByRole("table", { name: "Daily record worksheet" })).toBeVisible();
}

const place = (page: Page, selector: string) => page.locator(selector).first().evaluate(element => {
  const view = element.closest("main")?.getBoundingClientRect();
  if (!view) throw new Error("the record page has no scroller");
  const { top, bottom } = element.getBoundingClientRect();
  return { top: Math.round(top - view.top), bottom: Math.round(bottom - view.top), height: view.height };
});

const datePairs = (page: Page) => page.locator(".date-range-line .ds-date-picker").evaluateAll(pickers => pickers.map(picker => {
  const name = picker.querySelector(".ds-date-label");
  const field = picker.querySelector(".date-input-group");
  const panel = picker.closest('[role="dialog"]');
  if (!name || !field || !panel) throw new Error("a custom date is missing its label, field or popover");
  const text = document.createRange();
  text.selectNodeContents(name);
  const label = name.getBoundingClientRect();
  const input = field.getBoundingClientRect();
  const box = panel.getBoundingClientRect();
  return { lines: text.getClientRects().length, gap: input.left - label.right, width: input.width, left: input.left, top: input.top, spare: box.right - input.right };
}));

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

test("keeps the column names in view and names the person on every one of 96 records", async ({ page }) => {
  await openRecords(page, "loaded");
  await expect(page.locator(".records-person").filter({ hasText: "Synthetic person" })).toHaveCount(96);
  const info = page.locator("thead th").filter({ hasText: "Person" }).getByRole("button", { name: "4 not fully identified", exact: true });
  const exported = page.getByRole("button", { name: "Export", exact: true });
  await exported.focus();
  await expect(exported).toBeFocused();
  const person = page.locator("thead th").getByRole("button", { name: "Person", exact: true });
  await page.keyboard.press("Tab");
  const region = page.getByRole("region", { name: "Record rows" });
  if (await region.count()) {
    await expect(region).toBeFocused();
    await page.keyboard.press("Tab");
  }
  await expect(person).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(info).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toContainText("Identity restricted");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(info).toBeFocused();
  await page.locator("main").evaluate(main => { main.scrollTop = 1_800; });
  const head = await place(page, ".records-frame thead th");
  expect(head.top).toBe(0);
});

test("opens a row as one surface over the full table without moving a column", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openRecords(page, "people");
  await expect(page.getByRole("button", { name: "Show evidence for Sample Avery Lin", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Show evidence for Sample Avery Lin, record 2", exact: true })).toBeVisible();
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
  await page.clock.install({ time: "2026-12-21T20:00:00Z" });
  await mountStory(page, "spreadsheets/records/loading");
  await expect(page.getByLabel("Loading records", { exact: true })).toBeVisible();
  const loading = await columns();
  expect(loading).toHaveLength(5);
  await openRecords(page, "people");
  expect(await columns()).toEqual(loading);
  const progress = page.locator("thead .records-result").getByRole("status");
  await expect(progress).toHaveCount(0);
  await page.clock.pauseAt("2026-12-21T20:01:00Z");
  await page.getByRole("searchbox", { name: "Search records" }).fill("avery");
  await expect(progress).toHaveAccessibleName("Searching records");
  await expect(progress).toHaveText("");
  await expect(progress).toBeVisible();
  await expect(progress.locator("svg")).toBeVisible();
  await expect(page.locator("thead .records-result")).toHaveText("Result");
  expect(await columns()).toEqual(loading);
  await expect(progress).toBeInViewport({ ratio: 1 });
  await expect(progress).toHaveCSS("clip-path", "none");
  await expect(page.locator(".records-person")).toHaveCount(8);
  await page.clock.resume();
  const counts = page.getByRole("status").filter({ hasText: "3 records · 2 people" });
  await expect(counts).toHaveText("3 records · 2 people");
  await expect(progress).toHaveCount(0);
  await expect(counts).toHaveCSS("clip-path", "inset(50%)");
  await expect(page.locator(".records-person")).toHaveCount(3);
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

test("opens the custom dates over the table without moving the toolbar or the rows", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openRecords(page, "loaded");
  const exported = page.getByRole("button", { name: "Export", exact: true });
  const frame = page.locator(".records-frame");
  const button = await exported.boundingBox();
  const before = await frame.boundingBox();
  if (!button || !before) throw new Error("the Records page is missing Export or its table");
  expect(before.y - button.y - button.height).toBe(24);
  await page.getByRole("button", { name: / Dates$/u }).click();
  await page.getByRole("menuitemradio", { name: "Custom date", exact: true }).click();
  const start = page.getByRole("group", { name: "Custom dates" }).getByText("Start", { exact: true });
  await expect(start).toBeVisible();
  expect(await exported.boundingBox()).toEqual(button);
  expect(await frame.boundingBox()).toEqual(before);
  const label = await start.boundingBox();
  if (!label) throw new Error("the custom dates have no Start label");
  expect(Math.round(button.x + button.width)).toBe(Math.round(before.x + before.width));
  expect(label.y).toBeGreaterThanOrEqual(button.y + button.height);
  const wide = await datePairs(page);
  expect(wide.map(({ lines, width }) => [lines, Math.round(width)])).toEqual([[1, 136], [1, 136]]);
  for (const { gap, spare } of wide) {
    expect(gap).toBeGreaterThanOrEqual(4);
    expect(spare).toBeGreaterThanOrEqual(8);
  }
  expect(wide[1]?.top).toBe(wide[0]?.top);
  await page.setViewportSize({ width: 400, height: 900 });
  await expect.poll(async () => {
    const [from, to] = await datePairs(page);
    return from !== undefined && to !== undefined && to.top > from.top && to.left === from.left && to.lines === 1 && to.spare >= 8;
  }).toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.keyboard.press("Escape");
  await expect(start).toHaveCount(0);
  await expect(page.getByRole("button", { name: / Dates$/u })).toBeFocused();
  await page.getByRole("button", { name: / Dates$/u }).click();
  await page.getByRole("menuitemradio", { name: "Today", exact: true }).click();
  await expect(page.getByRole("button", { name: "Today Dates" })).toBeVisible();
  await expect(page.getByRole("table", { name: "Daily record worksheet" })).toBeVisible();
  expect(await frame.boundingBox()).toEqual(before);
});

test("anchors the custom dates to the dates menu on a narrow window and keeps a typed date that cannot be used", async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 768 });
  await openRecords(page, "loaded");
  await page.getByRole("button", { name: / Dates$/u }).click();
  await page.getByRole("menuitemradio", { name: "Custom date", exact: true }).click();
  const fields = page.getByRole("group", { name: "Custom dates" });
  const popover = page.getByRole("dialog", { name: "Custom date" });
  await expect(popover).toHaveCSS("opacity", "1");
  await popover.evaluate(element => Promise.all(element.getAnimations({ subtree: true }).map(animation => animation.finished)));
  const workflow = await page.getByRole("button", { name: / Workflow$/u }).boundingBox();
  const dates = await page.getByRole("button", { name: / Dates$/u }).boundingBox();
  const custom = await popover.boundingBox();
  const exported = await page.getByRole("button", { name: "Export", exact: true }).boundingBox();
  if (!workflow || !dates || !custom || !exported) throw new Error("the Records toolbar is missing a control");
  expect(Math.round(custom.x)).toBe(Math.round(dates.x));
  expect(custom.y).toBeGreaterThanOrEqual(dates.y + dates.height);
  expect(custom.x + custom.width).toBeLessThanOrEqual(760);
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
  await expect(popover).toBeVisible();
  await expect(page.getByRole("button", { name: "Dec 1 Dates" })).toBeVisible();
});

test("shows the pin of an unpinned spreadsheet on hover and focus only", async ({ page }) => {
  await mountStory(page, "spreadsheets/table/Spreadsheets");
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
  await mountStory(page, "spreadsheets/table/Spreadsheets");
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

test("keeps the failed download toast clear of the Records heading at minimum width", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  const viewport = page.locator('[data-slot="toast-viewport"]');
  await mountStory(page, "spreadsheets/records/loading");
  await expect(page.getByLabel("Loading records", { exact: true })).toBeVisible();
  await expect(viewport).toHaveCSS("width", "224px");
  await openRecords(page, "export-failed");
  await expect(viewport).toHaveCSS("width", "224px");
  await page.getByRole("button", { name: "All workflows Workflow" }).press("Enter");
  await page.getByRole("menuitemcheckbox", { name: "Person Lookup" }).press("Enter");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page.getByRole("menuitem", { name: "Excel (.xlsx)" }).first().click();
  await expect(page.getByText("Could not download records").first()).toBeVisible();
  const end = await page.getByRole("heading", { name: "Records", exact: true }).evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return range.getBoundingClientRect().right;
  });
  expect(await page.locator('[data-slot="toast-viewport"]').evaluate(element => element.getBoundingClientRect().left)).toBeGreaterThan(end);
});
