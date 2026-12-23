import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, saveStateFrame, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

const STORIES = [
  { story: "run-panel/pick/long-values", mayBreak: "Department" },
  { story: "run-panel/decision/pick-person", mayBreak: undefined },
] as const;

for (const viewport of DESKTOP_VIEWPORTS) for (const { story, mayBreak } of STORIES) {
  test(`every value of ${story} stays in view at ${viewport.width}`, async ({ mount, page }) => {
    await page.setViewportSize(viewport);
    await mount(story);
    const group = page.getByRole("radiogroup", { name: "Search results" });
    await expect(group.getByRole("radio")).toHaveCount(4);
    const { cut, split } = await group.evaluate((element, column) => {
      const view = element.getBoundingClientRect();
      const lines = (node: Node, start: number, end: number) => {
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, end);
        return [...range.getClientRects()];
      };
      const cut: string[] = [], split: string[] = [];
      const labels = [...element.querySelectorAll("th")].map(cell => cell.textContent);
      for (const cell of element.querySelectorAll<HTMLTableCellElement>("th:not(:first-child), td:not(:first-child)")) {
        const box = cell.getBoundingClientRect(), text = cell.textContent ?? "";
        const node = cell.firstChild;
        const boxes = node instanceof Text ? lines(node, 0, node.length) : [...cell.children].map(child => child.getBoundingClientRect());
        if (boxes.some(line => line.left < Math.max(view.left, box.left) - 1 || line.right > Math.min(view.right, box.right) + 1)) cut.push(text);
        if (!(node instanceof Text) || labels[cell.cellIndex] === column) continue;
        for (const word of text.matchAll(/\S+/gu)) if (new Set(lines(node, word.index, word.index + word[0].length).map(line => line.top)).size > 1) split.push(word[0]);
      }
      return { cut, split };
    }, mayBreak);
    expect(cut, "values outside the table or their cell").toEqual([]);
    expect(split, "words broken where they must stay whole").toEqual([]);
    await saveStateFrame(page, story, viewport.width);
  });
}
