import type { Locator } from "@playwright/test";
import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, saveStateFrame, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

const MATCH = { question: "Is this the right person?", values: "Request and UCPath values" };
const STORIES = [
  { story: "run-panel/compare/long-values", ...MATCH },
  { story: "run-panel/compare/one-row", ...MATCH },
  { story: "run-panel/compare/ten-rows", ...MATCH },
  { story: "run-panel/compare/spreadsheet-several-fields", question: "3 values differ from the spreadsheet", values: "Run and Spreadsheet values" },
] as const;

const textLefts = (cells: Locator) => cells.evaluateAll(elements => elements.map(element => {
  const text = document.createRange();
  text.selectNodeContents(element);
  return Math.round(text.getBoundingClientRect().left);
}));

for (const viewport of DESKTOP_VIEWPORTS) for (const { story, question, values } of STORIES) {
  test(`the values of ${story} line up with the title and stay inside the card at ${viewport.width}`, async ({ mount, page }) => {
    await page.setViewportSize(viewport);
    await mount(story);
    const card = page.getByRole("form", { name: question });
    const table = card.getByRole("table", { name: values });
    await expect(table).toBeVisible();
    const [title] = await textLefts(card.getByRole("heading"));
    const labels = await textLefts(table.locator("tbody th"));
    expect(new Set(labels), "every label starts where the title starts").toEqual(new Set([title]));
    const wide = await table.locator("thead").evaluate(head => getComputedStyle(head).position !== "absolute");
    const cells = await table.locator("tbody tr").first().locator("td").evaluateAll(elements => elements.map(element => Math.round(element.getBoundingClientRect().width)));
    expect(cells[0], "both values have the same width").toBe(cells[1]);
    expect(wide, "the narrow log stacks the two values").toBe(viewport.width === 1280);
    const overflow = await table.evaluate(element => element.scrollWidth - (element.parentElement?.clientWidth ?? 0));
    expect(overflow, "the table stays inside the card").toBeLessThanOrEqual(0);
    await saveStateFrame(page, `${story}/geometry`, viewport.width);
  });
}
