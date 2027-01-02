import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";
import { mount } from "../support/helpers/dashboard/smoke/gallery-mount.js";

const CLEAR = { backgroundColor: "rgba(0, 0, 0, 0)", boxShadow: "none" };
const SPOTS = ["icon", "slash", "space", "edge"] as const;

const calendar = (page: Page) => page.locator('[data-slot="calendar-popover"]');
const calendarButton = (field: Locator) => field.getByRole("button", { name: "Choose job end date Job end date", exact: true });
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

const themeColor = (field: Locator, token: string) => field.evaluate((group, name) => {
  const probe = document.createElement("i");
  probe.style.color = `var(${name})`;
  group.parentElement?.append(probe);
  const { color } = getComputedStyle(probe);
  probe.remove();
  return color;
}, token);

async function openGeneral(page: Page) {
  await mount(page, "settings/section/general");
  const field = page.locator('[data-settings-path$=".jobEndDate"] .date-input-group');
  await expect(field).toBeVisible();
  return { field, button: calendarButton(field) };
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

test("cycles Tab inside each Records calendar and restores the date filter's keyboard order after Escape", async ({ page }) => {
  await mount(page, "spreadsheets/records/loaded");
  await expect(page.getByRole("table", { name: "Daily record worksheet" })).toBeVisible();
  await page.getByRole("button", { name: / Dates$/u }).click();
  await page.getByRole("menuitemradio", { name: "Custom date", exact: true }).click();
  const fields = page.getByRole("group", { name: "Custom dates" });
  const panel = calendar(page);
  for (const name of [/^Choose start date/u, /^Choose end date/u]) {
    const trigger = fields.getByRole("button", { name });
    await trigger.press("Enter");
    await expect(panel).toBeVisible();
    const id = await panel.getAttribute("id");
    if (!id) throw new Error("The open Records calendar has no id");
    await expect(trigger).toHaveAttribute("aria-controls", id);
    await expect(panel.locator('[role="grid"] :focus')).toHaveCount(1);
    await page.keyboard.press("Tab");
    await expect(panel.getByRole("button", { name: /year selector/u })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(trigger).toBeFocused();
  }
  await page.keyboard.press("Shift+Tab");
  await expect(part(fields, "year").last()).toBeFocused();
});

test("draws one border and no ring while the pointer hovers, opens and leaves the job end date", async ({ page }) => {
  const { field, button } = await openGeneral(page);
  await button.hover();
  await expect(field).toHaveCSS("border", `1px solid ${await themeColor(field, "--ui-stroke-control")}`);
  expect(await look(button)).toEqual(CLEAR);
  await press(page, field, "icon");
  await expect(calendar(page)).toBeVisible();
  await page.getByRole("heading", { name: "General", exact: true }).click();
  await expect(calendar(page)).toHaveCount(0);
  await expect(button).toBeFocused();
  await button.hover();
  for (const element of [field, button]) {
    await expect(element).toHaveCSS("outline-style", "none");
    await expect(element).toHaveCSS("box-shadow", "none");
  }
  expect(await look(button)).toEqual(CLEAR);
  await expect(field).toHaveCSS("border", `1px solid ${await themeColor(field, "--ui-info")}`);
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
