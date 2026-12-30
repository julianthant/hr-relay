import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";
import { mount } from "../support/helpers/dashboard/smoke/gallery-mount.js";

const CLEAR = { backgroundColor: "rgba(0, 0, 0, 0)", boxShadow: "none" };
const SPOTS = ["icon", "slash", "space", "edge"] as const;

const calendar = (page: Page) => page.locator('[data-slot="calendar-popover"]');
const calendarButton = (field: Locator, name: string, label: string) => field.getByRole("button", { name: `${name} ${label}`, exact: true });
const part = (field: Locator, type: string) => field.locator(`[role="spinbutton"][data-type="${type}"]`);

async function press(page: Page, field: Locator, spot: typeof SPOTS[number]) {
  await field.scrollIntoViewIfNeeded();
  const places = await field.evaluate(group => {
    const box = group.getBoundingClientRect();
    const middle = (element: Element | null) => {
      if (!element) throw new Error("the date field is missing a part");
      const { left, right } = element.getBoundingClientRect();
      return (left + right) / 2;
    };
    const year = group.querySelector('[data-type="year"]');
    if (!year) throw new Error("the date field has no year");
    return {
      y: box.top + box.height / 2,
      icon: middle(group.querySelector("button svg")),
      slash: middle(group.querySelector('[data-type="literal"]')),
      space: year.getBoundingClientRect().right + 3,
      edge: box.left + 3,
    };
  });
  await page.mouse.click(places[spot], places.y);
}

const look = (element: Locator) => element.evaluate(node => {
  const { backgroundColor, boxShadow } = getComputedStyle(node);
  return { backgroundColor, boxShadow };
});

async function openGeneral(page: Page) {
  await mount(page, "settings/section/general");
  const field = page.locator('[data-settings-path$=".jobEndDate"] .date-input-group');
  await expect(field).toBeVisible();
  return { field, button: calendarButton(field, "Choose job end date", "Job end date") };
}

for (const spot of SPOTS) {
  test(`opens the job end calendar from the ${spot} and gives the focus back on Escape`, async ({ page }) => {
    const { field, button } = await openGeneral(page);
    await press(page, field, spot);
    await expect(calendar(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(calendar(page)).toHaveCount(0);
    await expect(button).toBeFocused();
    await expect(button).toHaveCSS("outline-style", "solid");
    await expect(button).toHaveCSS("outline-width", "2px");
    expect(await look(button)).toEqual(CLEAR);
  });
}

test("draws one quiet border while the pointer opens, leaves and hovers the job end date", async ({ page }) => {
  const { field, button } = await openGeneral(page);
  const border = await field.evaluate(group => getComputedStyle(group).border);
  await press(page, field, "icon");
  await expect(calendar(page)).toBeVisible();
  await page.getByRole("heading", { name: "General", exact: true }).click();
  await expect(calendar(page)).toHaveCount(0);
  await button.hover();
  for (const element of [field, button]) {
    await expect(element).toHaveCSS("outline-style", "none");
    await expect(element).toHaveCSS("box-shadow", "none");
  }
  expect(await look(button)).toEqual(CLEAR);
  await expect(field).toHaveCSS("border", border);
});

test("selects the pressed part of the job end date for typing without opening the calendar", async ({ page }) => {
  const { field } = await openGeneral(page);
  for (const type of ["month", "year", "day"]) {
    await part(field, type).click();
    await expect(part(field, type)).toBeFocused();
    await expect(calendar(page)).toHaveCount(0);
  }
  await page.keyboard.type("15");
  await expect(part(field, "day")).toHaveText("15");
  await expect(part(field, "year")).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(part(field, "day")).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(part(field, "day")).toHaveText("16");
  await expect(calendar(page)).toHaveCount(0);
});

test("opens each Records date from its empty space and keeps the custom dates open", async ({ page }) => {
  await mount(page, "spreadsheets/records/loaded");
  await page.getByRole("button", { name: / Dates$/u }).click();
  await page.getByRole("menuitemradio", { name: "Custom date", exact: true }).click();
  const dates = page.getByRole("group", { name: "Custom dates", exact: true });
  for (const [index, { name, label }] of [{ name: "Choose start date", label: "Start" }, { name: "Choose end date", label: "End" }].entries()) {
    const field = dates.locator(".date-input-group").nth(index);
    await part(field, "day").click();
    await expect(part(field, "day")).toBeFocused();
    await expect(calendar(page)).toHaveCount(0);
    await press(page, field, "space");
    await expect(page.getByRole("dialog", { name, exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(calendar(page)).toHaveCount(0);
    await expect(dates).toBeVisible();
    await expect(calendarButton(field, name, label)).toBeFocused();
  }
});
