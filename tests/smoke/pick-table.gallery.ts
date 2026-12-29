import type { Locator } from "@playwright/test";
import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, saveStateFrame, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

const STORY = "run-panel/pick/long-values";
const ROSTERS = "run-panel/pick/roster-conflict";
const SHARED_NUMBER = "run-panel/pick/roster-shared-number";
const LONG_NAME = '"Onboarding_hires_academic_personnel_2026" · Hires · Row 12';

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

const labelGaps = (group: Locator) => group.locator("td[data-label]:has(.ds-table-differs)").evaluateAll(cells => cells.map(cell => {
  const label = getComputedStyle(cell, "::before");
  const padding = label.boxSizing === "border-box" ? Number.parseFloat(label.paddingRight) : 0;
  const end = cell.getBoundingClientRect().left + Number.parseFloat(label.width) - padding;
  return (cell.querySelector(".ds-table-differs")?.getBoundingClientRect().left ?? Number.NaN) - end;
}));

const drawnLabels = (group: Locator) => group.locator("td[data-label]:has(.ds-table-differs)").evaluateAll((cells: HTMLElement[]) => cells.map(cell => {
  const style = getComputedStyle(cell, "::before");
  const probe = document.createElement("span");
  probe.textContent = cell.dataset.label ?? "";
  for (const property of ["box-sizing", "width", "padding-right", "font-family", "font-size", "font-weight", "letter-spacing", "white-space", "overflow-wrap", "word-break"]) {
    probe.style.setProperty(property, style.getPropertyValue(property));
  }
  probe.style.position = "absolute";
  cell.append(probe);
  const text = document.createRange();
  text.selectNodeContents(probe);
  const lines = [...text.getClientRects()];
  const end = cell.getBoundingClientRect().left + Math.max(...lines.map(line => line.right)) - probe.getBoundingClientRect().left;
  probe.remove();
  return { lines: lines.length, gap: (cell.querySelector(".ds-table-differs")?.getBoundingClientRect().left ?? Number.NaN) - end };
}));

const narrowLabels = (group: Locator) => group.locator("td[data-label]").evaluateAll(cells => cells.map(cell => cell.getAttribute("data-label")));

const choiceBoxes = (group: Locator) => group.getByRole("radio").evaluateAll((radios: HTMLElement[]) => radios.map(radio => {
  const { left, right, top, bottom } = radio.getBoundingClientRect();
  return { left, right, top, bottom, width: radio.offsetWidth, height: radio.offsetHeight };
}));

const firstLineTop = (cell: Locator) => cell.evaluate(element => {
  const text = document.createRange();
  text.selectNodeContents(element);
  return text.getClientRects()[0].top;
});

for (const viewport of DESKTOP_VIEWPORTS) {
  test(`every value of ${STORY} can be read beside the name at ${viewport.width}`, async ({ mount, page }) => {
    await page.setViewportSize(viewport);
    await mount(STORY);
    const group = page.getByRole("radiogroup", { name: "Search results" });
    await expect(group.getByRole("radio")).toHaveCount(4);
    const { cut, split } = await readValues(group);
    expect(cut, "values that never fit beside the held columns").toEqual([]);
    expect(split, "words broken over two lines").toEqual([]);
    await saveStateFrame(page, `${STORY}/geometry`, viewport.width);
  });

  test(`each saved row of ${ROSTERS} is a separate choice at least 24px high at ${viewport.width}`, async ({ mount, page }) => {
    await page.setViewportSize(viewport);
    await mount(ROSTERS);
    const group = page.getByRole("radiogroup", { name: "Hires" });
    await expect(group.getByRole("radio")).toHaveCount(3);
    const boxes = await choiceBoxes(group);
    for (const { width, height } of boxes) expect(Math.min(width, height), "the smaller side of a choice").toBeGreaterThanOrEqual(24);
    const overlaps = boxes.flatMap((box, index) => boxes.slice(index + 1).filter(next =>
      box.left < next.right - 0.5 && next.left < box.right - 0.5 && box.top < next.bottom - 0.5 && next.top < box.bottom - 0.5));
    expect(overlaps, "choices that cover each other").toEqual([]);
    await saveStateFrame(page, `${ROSTERS}/geometry`, viewport.width);
  });
}

test(`the choices of ${ROSTERS} keep their full names with Confirm in view in a narrow log`, async ({ mount, page }) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  await mount(ROSTERS);
  const group = page.getByRole("radiogroup", { name: "Hires" });
  for (const name of [LONG_NAME, '"Roster B" · Hires · Row 8']) {
    await expect(group.getByRole("radio", { name, exact: true })).toBeInViewport({ ratio: 1 });
    await expect(group.getByRole("button", { name: `Show ${name}`, exact: true })).toBeInViewport({ ratio: 1 });
  }
  await expect(page.getByRole("button", { name: "Confirm", exact: true })).toBeInViewport({ ratio: 1 });
  expect(await narrowLabels(group)).toEqual(["Row 12", "Row 8", "Row 12", "Row 8"]);
  const labels = await drawnLabels(group);
  expect(labels.map(({ lines }) => lines), "lines of each row number").toEqual([1, 1]);
  for (const { gap } of labels) expect(gap, "space between the row number and the sign").toBeGreaterThanOrEqual(0);
  const second = group.getByRole("radio", { name: '"Roster B" · Hires · Row 8', exact: true });
  await second.click();
  await expect(second).toBeChecked();
  await group.getByRole("button", { name: `Show ${LONG_NAME}`, exact: true }).click();
  const caption = page.getByRole("paragraph").filter({ hasText: LONG_NAME });
  await expect(caption).toHaveText(LONG_NAME);
  expect(await caption.evaluate(element => element.scrollWidth - element.clientWidth), "pixels the opened row's name runs past its card").toBe(0);
  await expect(second).toBeChecked();
  await expect(group.getByRole("radio", { name: LONG_NAME, exact: true })).not.toBeChecked();
});

test(`a long workbook name of ${SHARED_NUMBER} wraps before the differs sign in a narrow log`, async ({ mount, page }) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  await mount(SHARED_NUMBER);
  const group = page.getByRole("radiogroup", { name: "Hires" });
  const names = [LONG_NAME, '"Roster B" · Hires · Row 12'];
  await expect(group.getByRole("radio", { name: LONG_NAME, exact: true })).toBeVisible();
  expect(await narrowLabels(group)).toEqual([...names, ...names]);
  const gaps = await labelGaps(group);
  expect(gaps).toHaveLength(2);
  for (const gap of gaps) expect(gap, "space between the workbook name and the sign").toBeGreaterThanOrEqual(0);
  const labels = await drawnLabels(group);
  expect(labels).toHaveLength(2);
  for (const { lines, gap } of labels) {
    expect(lines, "lines of the workbook name").toBeGreaterThan(1);
    expect(gap, "space between the drawn workbook name and the sign").toBeGreaterThanOrEqual(0);
  }
  await saveStateFrame(page, `${SHARED_NUMBER}/geometry`, 1024);
});

test(`the saved rows of ${ROSTERS} line up with their heading in a wide log`, async ({ mount, page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await mount(ROSTERS);
  const row = page.getByRole("table", { name: "Roster rows compared" }).locator("tbody tr").first();
  const heading = await firstLineTop(row.locator("th"));
  for (const index of [0, 1]) {
    const name = await firstLineTop(row.getByRole("radio").nth(index).locator("span"));
    expect(Math.abs(name - heading), "the name starts on the heading's line").toBeLessThanOrEqual(1);
  }
});
