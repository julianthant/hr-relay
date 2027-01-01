import type { Page } from "@playwright/test";
import { seedWorkbook } from "../support/helpers/dashboard/smoke/seed-workbook.js";
import { expect, SEEDED_PREFERENCE_WRITE, test } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";

const LAUNCHER = "button.assistant-launcher";
const SHEETS = 8;

async function boxOf(page: Page, selector: string) {
  const found = await page.locator(selector).boundingBox();
  if (found === null) throw new Error(`${selector} is not drawn`);
  return found;
}

async function dragBy(page: Page, x: number, y: number) {
  const from = await boxOf(page, LAUNCHER);
  const start = { x: from.x + from.width / 2, y: from.y + from.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + x, start.y + y, { steps: 12 });
  await page.mouse.up();
  await page.locator(LAUNCHER).evaluate(button => Promise.all(button.getAnimations().map(animation => animation.finished)));
}

test("the assistant button moves by dragging, stays put after a reload and opens the panel where it always opens", async ({ dashboard, failures, page }) => {
  failures.allow(SEEDED_PREFERENCE_WRITE, "the seeded backend cannot save the chosen workflow");
  await dashboard.open();
  const launcher = page.locator(LAUNCHER), panel = page.locator("#hub-shell-assistant");
  await launcher.click();
  await expect(panel).toBeVisible();
  const opensAt = await boxOf(page, "#hub-shell-assistant");
  await page.keyboard.press("Escape");
  await expect(launcher).toBeFocused();

  await dragBy(page, -500, -300);
  await expect(panel).toBeHidden();
  const moved = await boxOf(page, LAUNCHER);
  await page.reload();
  await expect.poll(async () => Math.round((await boxOf(page, LAUNCHER)).x)).toBe(Math.round(moved.x));
  expect(Math.round((await boxOf(page, LAUNCHER)).y)).toBe(Math.round(moved.y));

  await launcher.click();
  await expect(panel).toBeVisible();
  expect(await boxOf(page, "#hub-shell-assistant")).toEqual(opensAt);
});

test("a quick drag moves the assistant button and not the link under it", async ({ dashboard, page }) => {
  await dashboard.open();
  await dashboard.openDataPage("Spreadsheets");
  const link = await boxOf(page, 'nav[aria-label="Settings sections"] >> role=link[name="General"]');
  const corner = await boxOf(page, LAUNCHER);
  const over = { x: link.x + link.width / 2, y: link.y + link.height / 2 };
  await dragBy(page, over.x - corner.x - corner.width / 2, over.y - corner.y - corner.height / 2);
  const parked = await boxOf(page, LAUNCHER);
  expect(parked.x + parked.width / 2).toBeCloseTo(over.x, 0);
  expect(parked.y + parked.height / 2).toBeCloseTo(over.y, 0);

  await page.mouse.move(over.x, over.y);
  await page.mouse.down();
  await page.mouse.move(over.x + 40, over.y);
  await page.mouse.move(over.x + 400, over.y + 200, { steps: 6 });
  await expect(page.locator(LAUNCHER)).toHaveAttribute("data-held", "true");
  await page.mouse.up();
  await page.locator(LAUNCHER).evaluate(button => Promise.all(button.getAnimations().map(animation => animation.finished)));
  const moved = await boxOf(page, LAUNCHER);
  expect(moved.x - parked.x).toBeCloseTo(400, 0);
  expect(moved.y - parked.y).toBeCloseTo(200, 0);
  await expect(page.locator("#hub-shell-assistant")).toBeHidden();
});

test("the held assistant button lifts, and does not with reduced motion", async ({ dashboard, page }) => {
  await dashboard.open();
  const launcher = page.locator(LAUNCHER);
  const heldScale = (button: Element) => getComputedStyle(button).scale;
  const holdAt = async (x: number, y: number) => {
    await launcher.hover();
    await page.mouse.down();
    await page.mouse.move(x, y, { steps: 4 });
    await expect(launcher).toHaveAttribute("data-held", "true");
  };
  await page.emulateMedia({ reducedMotion: "reduce" });
  await holdAt(640, 360);
  expect(await launcher.evaluate(heldScale)).toBe("none");
  await page.mouse.up();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await holdAt(800, 420);
  await expect.poll(() => launcher.evaluate(heldScale)).toBe("1.06");
  await page.mouse.up();
});

test("the assistant button rests above the Sessions console and stays inside a smaller window", async ({ dashboard, page }) => {
  await dashboard.open();
  await page.getByRole("button", { name: "Sessions console", exact: true }).click();
  const dock = await boxOf(page, "#sessions-console"), corner = await boxOf(page, LAUNCHER);
  expect(corner.y + corner.height).toBeLessThan(dock.y);

  await page.setViewportSize({ width: 800, height: 500 });
  const small = await boxOf(page, LAUNCHER);
  expect(small.x + small.width).toBeLessThanOrEqual(800);
  expect(small.y + small.height).toBeLessThanOrEqual(500);
});

test("the assistant button keeps its place on Spreadsheets, clear of the last row, and stays off the rest of Settings", async ({ dashboard, page, seeded }) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  const csv = "Employee ID,Name\nS0,Sample 0";
  await seedWorkbook(page, seeded.baseUrl, { name: "Formula roster", csv, hasFormulas: true });
  for (let index = 1; index < SHEETS; index++) await seedWorkbook(page, seeded.baseUrl, { name: `Synthetic roster ${String(index)}`, csv });
  await dashboard.open();
  const corner = await boxOf(page, LAUNCHER);
  await dashboard.openDataPage("Spreadsheets");
  await expect(page.locator(LAUNCHER)).toBeVisible();
  expect(await boxOf(page, LAUNCHER)).toEqual(corner);
  await expect(page.locator(".sv2-row")).toHaveCount(SHEETS);
  await page.keyboard.press("Tab");
  const scrolled = await page.locator(".settings-content").evaluate(content => {
    content.scrollTop = content.scrollHeight;
    return content.scrollTop;
  });
  expect(scrolled, "the list is longer than the window").toBeGreaterThan(0);
  const finalRow = page.locator(".sv2-row").last();
  await finalRow.focus();
  await expect(finalRow).toHaveCSS("outline-offset", "-2px");
  const row = await boxOf(page, ".sv2-row >> nth=-1");
  expect(row.y + row.height).toBeLessThanOrEqual(corner.y);
  await page.locator(LAUNCHER).click();
  await expect(page.locator("#hub-shell-assistant")).toBeVisible();
  const panel = await boxOf(page, "#hub-shell-assistant");
  expect(await boxOf(page, ".sv2-row >> nth=-1")).toEqual(row);
  await page.locator(".settings-content").evaluate(content => { content.scrollTop = content.scrollHeight; });
  const last = await boxOf(page, ".sv2-row >> nth=-1");
  expect(last.y + last.height).toBeLessThanOrEqual(panel.y);
  const formulaLast = await finalRow.getAttribute("aria-label") === "Formula roster";
  await finalRow.click();
  await checkSheet(page, panel, formulaLast);
  await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button").first().click();
  await page.getByRole("listitem", { name: formulaLast ? "Synthetic roster 1" : "Formula roster" }).press("Enter");
  await checkSheet(page, panel, !formulaLast);
  await page.getByRole("button", { name: "Close assistant" }).click();
  await dashboard.openDataPage("General");
  await expect(page.locator(LAUNCHER)).toHaveCount(0);
});

for (const width of [1024, 1120]) {
  test(`the last spreadsheet row stops just above the assistant button in a ${String(width)}px window`, async ({ dashboard, page, seeded }) => {
    await page.setViewportSize({ width, height: 720 });
    const names = Array.from({ length: SHEETS }, (_, index) => `Clearance roster ${String(index)}`);
    for (const name of names) await seedWorkbook(page, seeded.baseUrl, { name, csv: "Employee ID,Name\nS0,Sample 0" });
    await dashboard.open();
    await dashboard.openDataPage("Spreadsheets");
    await expect(page.locator(".sv2-row")).toHaveCount(SHEETS);
    const content = page.locator(".settings-content");
    await content.evaluate(element => { element.scrollTop = element.scrollHeight; });
    expect(await content.evaluate(element => element.scrollTop), "the list is longer than the window").toBeGreaterThan(0);
    const row = await boxOf(page, ".sv2-row >> nth=-1");
    const gap = (await boxOf(page, LAUNCHER)).y - row.y - row.height;
    expect(gap, "the button covers no part of the row").toBeGreaterThanOrEqual(0);
    expect(gap, "the list ends without a blank band").toBeLessThanOrEqual(16);
  });
}

async function checkSheet(page: Page, panel: Awaited<ReturnType<typeof boxOf>>, formulas: boolean) {
  const grid = page.getByRole("region", { name: "Worksheet cells" });
  await expect(grid).toBeVisible();
  expect(await boxOf(page, "#hub-shell-assistant")).toEqual(panel);
  await grid.evaluate(element => { element.scrollLeft = element.scrollWidth; });
  const column = await boxOf(page, ".sv2-grid thead th >> nth=-1");
  expect(column.x + column.width).toBeLessThanOrEqual(panel.x);
  expect(column.x + column.width).toBeGreaterThan((await boxOf(page, ".sv2-card:has(.sv2-grid)")).x);
  if (!formulas) {
    await expect(page.getByRole("complementary", { name: "Columns" })).toBeVisible();
    return;
  }
  await page.getByRole("button", { name: /^Columns/u }).click();
  const menu = page.getByRole("dialog", { name: "Columns" });
  await expect(menu).toBeVisible();
  await expect.poll(() => menu.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(bounds.right - 20, bounds.bottom - 20));
  })).toBe(true);
  await page.keyboard.press("Escape");
}
