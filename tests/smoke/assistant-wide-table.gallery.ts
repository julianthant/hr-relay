import type { Locator } from "@playwright/test";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

test.use({ viewport: { width: 1280, height: 720 } });

const fade = (table: Locator) => table.evaluate(element => getComputedStyle(element, "::after").opacity);

test("a wide answer table fades at the right until the keyboard reaches its end", async ({ mount, page }) => {
  await mount("assistant-reply-parts/model/table-wide");
  const table = page.locator(".reply-table");
  const scroller = table.getByRole("region");
  const left = () => scroller.evaluate(element => element.scrollWidth - element.clientWidth - element.scrollLeft);
  expect(await left(), "the table is wider than the panel").toBeGreaterThan(50);
  await expect.poll(() => fade(table)).toBe("1");
  expect(await table.evaluate(element => getComputedStyle(element, "::after").content)).toContain("›");
  const header = table.getByRole("columnheader").last();
  const layer = await table.evaluate(element => Number(getComputedStyle(element, "::after").zIndex));
  expect(layer).toBeGreaterThan(await header.evaluate(element => Number(getComputedStyle(element).zIndex)));
  await scroller.focus();
  await expect.poll(async () => {
    await page.keyboard.press("ArrowRight");
    return left();
  }).toBeLessThan(1);
  await expect.poll(() => fade(table)).toBe("0");
});

test("the values under a wide approval table stay above its fade", async ({ mount, page }) => {
  await mount("assistant-reply-parts/proposal/wide");
  const table = page.locator(".reply-table"), saves = table.locator("[data-saves] .reply-fact-value");
  await expect(saves).toHaveText("Yes");
  await expect.poll(() => fade(table)).toBe("1");
  const layers = await saves.evaluate(value => {
    const holder = value.closest(".reply-table") ?? value, fadeStyle = getComputedStyle(holder, "::after");
    const inside = holder.getBoundingClientRect().right + 8 - value.getBoundingClientRect().right < Number.parseFloat(fadeStyle.width);
    return { inside, above: Number(getComputedStyle(value).zIndex) > Number(fadeStyle.zIndex) };
  });
  expect(layers).toEqual({ inside: true, above: true });
});

test("an answer table that fits has no fade", async ({ mount, page }) => {
  await mount("assistant-reply-parts/model/table");
  await expect(page.locator(".reply-table")).toBeVisible();
  expect(await fade(page.locator(".reply-table"))).toBe("0");
});

test("the empty message field shows its focus edge after a key press only", async ({ mount, page }) => {
  await mount("assistant/turn/idle");
  const field = page.locator("textarea[name=message]");
  const composer = page.locator(".hub-composer").filter({ has: field });
  await field.click();
  await page.evaluate(() => { document.documentElement.dataset.hubInput = "pointer"; });
  await expect(composer).toHaveCSS("box-shadow", "none");
  await expect(composer).toHaveCSS("outline-style", "none");
  await field.press("ArrowRight");
  await expect(composer).toHaveCSS("outline-style", "solid");
  await expect(composer).toHaveCSS("outline-width", "2px");
  await expect(composer).toHaveCSS("box-shadow", "none");
});

test("the text of a date field has the size of the text in other fields", async ({ mount, page }) => {
  await mount("settings/section/general");
  const size = (locator: Locator) => locator.first().evaluate(element => getComputedStyle(element).fontSize);
  expect(await size(page.locator(".date-input-group__segment"))).toBe(await size(page.locator(".ds-select-control")));
});

for (const story of ["started/linked", "stress/long-names"]) {
  test(`a linked person has only its row arrow in ${story}`, async ({ mount, page }) => {
    await mount(`assistant-reply-parts/${story}`);
    const table = page.locator(".reply-table").first();
    await expect(table.locator(".reply-open").first()).toBeVisible();
    await expect(table.getByRole("columnheader")).toHaveCount(1);
    expect(await table.evaluate(element => getComputedStyle(element, "::after").content)).toBe("none");
  });
}

test("the queued card shows three whole rows before scrolling", async ({ mount, page }) => {
  await mount("assistant/queue/many");
  const queue = page.locator(".hub-queue");
  await expect(queue.getByRole("listitem")).toHaveCount(5);
  expect(await queue.evaluate(list => list.clientHeight)).toBe(116);
});
