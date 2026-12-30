import type { Locator, Page } from "@playwright/test";
import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, saveStateFrame, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

const STORY = "run-panel/pick/long-values";
const ROSTERS = "run-panel/pick/roster-conflict";
const SHARED_NUMBER = "run-panel/pick/roster-shared-number";
const DIFFERENCES = "run-panel/pick/roster-several-differences";
const DATA_ROSTERS = "run-panel/data/roster-conflict";
const DATA_SHARED_NUMBER = "run-panel/data/roster-shared-number";
const DATA_FOUR_ROWS = "run-panel/data/roster-four-rows";
const LONG_NAME = "Onboarding_hires_academic_personnel_2026 · Hires · Row 12";
const OTHER_NAME = "Roster B · Hires · Row 8";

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

const drawnLabels = (table: Locator) => table.locator("td[data-label]:has(.ds-table-differs)").evaluateAll((cells: HTMLElement[]) => cells.map(cell => {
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
  return { label: cell.dataset.label, lines: lines.length, gap: (cell.querySelector(".ds-table-differs")?.getBoundingClientRect().left ?? Number.NaN) - end };
}));

const choiceBoxes = (group: Locator) => group.getByRole("radio").evaluateAll((radios: HTMLElement[]) => radios.map(radio => {
  const { left, right, top, bottom } = radio.getBoundingClientRect();
  return { left, right, top, bottom, width: radio.offsetWidth, height: radio.offsetHeight };
}));

const textBox = (element: Locator) => element.evaluate(node => {
  const text = document.createRange();
  text.selectNodeContents(node);
  const { left, right, top, bottom } = text.getBoundingClientRect();
  return { left, right, top, bottom };
});

const leftEdges = (scopes: readonly Locator[], texts: readonly string[]) => Promise.all(scopes.flatMap(scope =>
  texts.map(async text => (await textBox(scope.getByText(text, { exact: true }).first())).left)));

const boxOf = async (element: Locator) => {
  const box = await element.boundingBox();
  if (box === null) throw new Error("the gallery element has no box");
  return { left: box.x, right: box.x + box.width, top: box.y, bottom: box.y + box.height };
};

async function comparedInData(page: Page, width?: number) {
  await page.getByRole("button", { name: "View data", exact: true }).click();
  const data = page.getByRole("region", { name: "Run data", exact: true });
  await expect(data).toBeVisible();
  if (width !== undefined) await data.evaluate((element, pixels) => { element.style.width = `${String(pixels)}px`; }, width);
  return data.getByRole("table", { name: "Roster rows compared" });
}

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
    for (const name of ["Casey", "Kasey"]) await expect(group.getByText(name, { exact: true })).toHaveCSS("font-weight", "500");
    const boxes = await choiceBoxes(group);
    for (const { width, height } of boxes) expect(Math.min(width, height), "the smaller side of a choice").toBeGreaterThanOrEqual(24);
    const overlaps = boxes.flatMap((box, index) => boxes.slice(index + 1).filter(next =>
      box.left < next.right - 0.5 && next.left < box.right - 0.5 && box.top < next.bottom - 0.5 && next.top < box.bottom - 0.5));
    expect(overlaps, "choices that cover each other").toEqual([]);
    await saveStateFrame(page, `${ROSTERS}/geometry`, viewport.width);
  });

  test(`the differing values of ${DIFFERENCES} line up across its choices and details at ${viewport.width}`, async ({ mount, page }) => {
    await page.setViewportSize(viewport);
    await mount(DIFFERENCES);
    const group = page.getByRole("radiogroup", { name: "Hires" });
    const [first, second] = [LONG_NAME, OTHER_NAME].map(name => group.getByRole("radio", { name, exact: true }));
    await group.getByRole("button", { name: `Details for ${LONG_NAME}`, exact: true }).click();
    const details = group.getByRole("group", { name: LONG_NAME, exact: true });
    const labels = await leftEdges([first, second, details], ["Lived name", "Employee ID"]);
    const values = [...await leftEdges([first, details], ["Cas", "—"]), ...await leftEdges([second], ["Kas", "Filled"])];
    expect(Math.max(...labels) - Math.min(...labels), "pixels between the label edges").toBeLessThanOrEqual(1);
    expect(Math.max(...values) - Math.min(...values), "pixels between the value edges").toBeLessThanOrEqual(1);
    expect(Math.min(...values) - Math.max(...labels), "the values stand in their own column").toBeGreaterThan(24);
    expect(await group.evaluate(element => element.scrollWidth - element.clientWidth), "pixels the choices run past their card").toBe(0);
    await saveStateFrame(page, `${DIFFERENCES}/geometry`, viewport.width);
  });
}

test(`the choices of ${ROSTERS} keep their full names with Confirm in view in a narrow log`, async ({ mount, page }) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  await mount(ROSTERS);
  const group = page.getByRole("radiogroup", { name: "Hires" });
  for (const name of [LONG_NAME, OTHER_NAME]) {
    const choice = group.getByRole("radio", { name, exact: true });
    await expect(choice).toBeInViewport({ ratio: 1 });
    const source = await textBox(choice.getByText(name, { exact: true }));
    const { left, right } = await boxOf(choice);
    expect(source.left, "the source starts inside its choice").toBeGreaterThanOrEqual(left);
    expect(source.right, "the source ends inside its choice").toBeLessThanOrEqual(right);
    const toggle = group.getByRole("button", { name: `Details for ${name}`, exact: true });
    await expect(toggle).toBeInViewport({ ratio: 1 });
    expect((await boxOf(toggle)).bottom, "Details stands clear of the source").toBeLessThanOrEqual(source.top + 1);
  }
  await expect(page.getByRole("button", { name: "Confirm", exact: true })).toBeInViewport({ ratio: 1 });
  expect(await group.evaluate(element => element.scrollWidth - element.clientWidth), "pixels the choices run past their card").toBe(0);
});

test(`a captured row of ${ROSTERS} opens between its own choice and the next one`, async ({ mount, page }) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  await mount(ROSTERS);
  const group = page.getByRole("radiogroup", { name: "Hires" });
  const [first, second] = [LONG_NAME, OTHER_NAME].map(name => group.getByRole("radio", { name, exact: true }));
  await second.click();
  await expect(second).toBeChecked();
  await group.getByRole("button", { name: `Details for ${LONG_NAME}`, exact: true }).click();
  const details = group.getByRole("group", { name: LONG_NAME, exact: true });
  await expect(details.getByRole("definition")).toHaveCount(5);
  const box = await boxOf(details);
  expect(box.top, "the details start under their choice").toBeGreaterThanOrEqual((await boxOf(first)).bottom - 1);
  expect(box.bottom, "the details end above the next choice").toBeLessThanOrEqual((await boxOf(second)).top + 1);
  expect(await details.evaluate(element => element.scrollWidth - element.clientWidth), "pixels the details run past their choice").toBe(0);
  await expect(second).toBeChecked();
  await expect(first).not.toBeChecked();
  await saveStateFrame(page, `${ROSTERS}/details`, 1024);
});

test(`a long workbook name of ${SHARED_NUMBER} stays whole on its own choice in a narrow log`, async ({ mount, page }) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  await mount(SHARED_NUMBER);
  const group = page.getByRole("radiogroup", { name: "Hires" });
  await expect(group.getByRole("radio")).toHaveCount(2);
  for (const name of [LONG_NAME, "Roster B · Hires · Row 12"]) {
    await expect(group.getByRole("radio", { name, exact: true }).getByText(name, { exact: true })).toBeInViewport({ ratio: 1 });
  }
  expect(await group.evaluate(element => element.scrollWidth - element.clientWidth), "pixels the choices run past their card").toBe(0);
  await saveStateFrame(page, `${SHARED_NUMBER}/geometry`, 1024);
});

test(`the choices of ${ROSTERS} line up with their title and the row number field stands beside its label`, async ({ mount, page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await mount(ROSTERS);
  const group = page.getByRole("radiogroup", { name: "Hires" });
  const title = await textBox(page.getByRole("heading", { name: "Hires", exact: true }));
  for (const radio of await group.getByRole("radio").all()) {
    expect(Math.abs((await boxOf(radio.locator("svg"))).left - title.left), "the mark starts under the title").toBeLessThanOrEqual(1.5);
  }
  const label = await textBox(group.getByRole("radio", { name: "Enter row number", exact: true }).getByText("Enter row number", { exact: true }));
  const field = await boxOf(group.getByRole("textbox", { name: "Enter row number", exact: true }));
  expect(field.left - label.right, "space between the label and its field").toBeGreaterThanOrEqual(0);
  expect(field.left - label.right, "space between the label and its field").toBeLessThanOrEqual(16);
});

test(`the narrow table of ${DATA_ROSTERS} labels each value with its row number on one line`, async ({ mount, page }) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  await mount(DATA_ROSTERS);
  const labels = await drawnLabels(await comparedInData(page, 400));
  expect(labels.map(({ label, lines }) => [label, lines])).toEqual([["Row 12", 1], ["Row 8", 1]]);
  for (const { gap } of labels) expect(gap, "space between the row number and the sign").toBeGreaterThanOrEqual(0);
});

test(`a long workbook name of ${DATA_SHARED_NUMBER} wraps before the differs sign in a narrow table`, async ({ mount, page }) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  await mount(DATA_SHARED_NUMBER);
  const labels = await drawnLabels(await comparedInData(page, 400));
  expect(labels.map(({ label }) => label)).toEqual([LONG_NAME, "Roster B · Hires · Row 12"]);
  for (const { lines, gap } of labels) {
    expect(lines, "lines of the workbook name").toBeGreaterThan(1);
    expect(gap, "space between the drawn workbook name and the sign").toBeGreaterThanOrEqual(0);
  }
  await saveStateFrame(page, `${DATA_SHARED_NUMBER}/geometry`, 1024);
});

test(`the saved rows of ${DATA_ROSTERS} line up with their heading in a wide table`, async ({ mount, page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await mount(DATA_ROSTERS);
  const row = (await comparedInData(page)).locator("tbody tr").first();
  const heading = await textBox(row.locator("th"));
  for (const index of [0, 1]) {
    const name = await textBox(row.locator("td").nth(index).locator("span").first());
    expect(Math.abs(name.top - heading.top), "the name starts on the heading's line").toBeLessThanOrEqual(1);
  }
});

test(`the four saved rows of ${DATA_FOUR_ROWS} stack inside their card instead of scrolling sideways`, async ({ mount, page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await mount(DATA_FOUR_ROWS);
  const table = await comparedInData(page);
  const names = await Promise.all([0, 1, 2, 3].map(async index => textBox(table.locator("tbody tr").first().locator("td").nth(index))));
  for (const [index, { top }] of names.slice(1).entries()) expect(top, "each name starts below the last one").toBeGreaterThanOrEqual(names[index].bottom);
  expect(await table.evaluate(element => element.scrollWidth - (element.parentElement?.clientWidth ?? 0)), "pixels the table runs past its card").toBeLessThanOrEqual(0);
});
