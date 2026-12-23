import type { Locator } from "@playwright/test";
import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, saveStateFrame, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

const STORIES = ["run-panel/pick/long-values", "run-panel/decision/pick-person"] as const;

function readValues(group: Locator) {
  return group.evaluate(element => {
    const view = element.getBoundingClientRect();
    const cut: string[] = [], split: string[] = [];
    for (const cell of element.querySelectorAll<HTMLTableCellElement>("tr:not(:last-child) > :is(th, td):not(:first-child)")) {
      const held = getComputedStyle(cell).position === "sticky";
      element.scrollLeft = 0;
      const name = cell.parentElement?.children[1].getBoundingClientRect().right ?? view.left;
      const left = held ? view.left : name;
      if (!held) element.scrollLeft = Math.max(0, cell.getBoundingClientRect().right - view.right);
      const text = document.createRange();
      text.selectNodeContents(cell);
      const lines = [...text.getClientRects()];
      if (lines.length === 0 || lines.some(line => line.left < left - 1 || line.right > view.right + 1)) cut.push(cell.textContent);
      const node = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT).nextNode();
      for (const word of (node?.textContent ?? "").matchAll(/\S+/gu)) {
        if (node === null) break;
        const range = document.createRange();
        range.setStart(node, word.index);
        range.setEnd(node, word.index + word[0].length);
        if (new Set([...range.getClientRects()].map(line => line.top)).size > 1) split.push(word[0]);
      }
    }
    element.scrollLeft = 0;
    return { cut, split };
  });
}

for (const viewport of DESKTOP_VIEWPORTS) for (const story of STORIES) {
  test(`every value of ${story} can be read beside the name at ${viewport.width}`, async ({ mount, page }) => {
    await page.setViewportSize(viewport);
    await mount(story);
    const group = page.getByRole("radiogroup", { name: "Search results" });
    await expect(group.getByRole("radio")).toHaveCount(4);
    const { cut, split } = await readValues(group);
    expect(cut, "values that never fit beside the held columns").toEqual([]);
    expect(split, "words broken over two lines").toEqual([]);
    await saveStateFrame(page, story, viewport.width);
  });
}

function reasonsUnderActions(group: Locator) {
  return group.evaluate(element => {
    const view = element.getBoundingClientRect();
    return [...element.querySelectorAll("tbody td:last-child")].flatMap(actions => {
      const reason = actions.previousElementSibling;
      if (reason === null) throw new Error("the row has no reason cell");
      const held = actions.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(reason);
      const clear = [...text.getClientRects()].every(line => line.right <= held.left);
      return clear && held.right <= view.right ? [] : [reason.textContent];
    });
  });
}

for (const viewport of DESKTOP_VIEWPORTS) {
  test(`every rejected row shows its whole reason beside Fix and Exclude at ${viewport.width}`, async ({ mount, page }) => {
    await page.setViewportSize(viewport);
    await mount("intake/rows/many");
    const group = page.getByRole("group", { name: "Rows", exact: true });
    await expect(group.getByRole("button", { name: "Fix row 2, Full Name as written on the department onboarding roster" })).toBeVisible();
    expect(await reasonsUnderActions(group), "reasons that run under the row actions").toEqual([]);
  });
}
