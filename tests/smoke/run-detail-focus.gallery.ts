import type { Locator, Page } from "@playwright/test";
import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { focusRing } from "../support/helpers/dashboard/smoke/focus-ring.js";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

async function showRun(page: Page, story: string) {
  await page.goto("/");
  await page.evaluate(id => {
    const render: unknown = Reflect.get(window, "mount");
    if (typeof render !== "function") throw new Error("Missing gallery mount");
    Reflect.apply(render, window, [{ story: `run-panel/${id}` }]);
  }, story);
}

async function expectWholeRing(target: Locator, state: string) {
  await expect(target, state).toBeFocused();
  const { reach, room } = await target.evaluate(node => {
    const scroller = node.closest('[aria-label="Run logs"]');
    if (scroller === null) throw new Error("The focused row is outside Run logs");
    const { outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(node);
    return {
      reach: outlineStyle === "none" ? 0 : parseFloat(outlineWidth) + parseFloat(outlineOffset),
      room: node.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
    };
  });
  expect(reach, state).toBe(3);
  expect(room, state).toBeGreaterThan(reach - 0.5);
}

async function expectUncutRing(option: Locator) {
  await expect(option).toBeFocused();
  await expect(option).toHaveCSS("outline-style", "solid");
  await expect(option).toHaveCSS("outline-width", "2px");
  await expect.poll(async () => (await focusRing(option)).cut).toEqual([]);
}

test("an unclear answer leaves the first Data row in place", async ({ page }) => {
  const first = page.getByRole("region", { name: "Run data", exact: true }).locator("dt").first();
  const rowIn = async (story: string) => {
    await showRun(page, story);
    await page.getByRole("button", { name: "View data", exact: true }).press("Enter");
    await expect(first).toBeVisible();
    return first.boundingBox();
  };
  const before = await rowIn("member/loaded");
  const after = await rowIn("member/unconfirmed");
  await expect(page.locator("[data-log-notices]")).toBeVisible();
  expect(after).toEqual(before);
});

test("an unclear answer and its replay leave the first Logs row in place with its whole focus ring", async ({ page }) => {
  const logs = page.getByRole("region", { name: "Run logs", exact: true });
  const first = logs.locator("time").first();
  await showRun(page, "member/loaded");
  await expect(first).toBeVisible();
  const before = await first.boundingBox();
  for (const state of ["unconfirmed", "replaying"]) {
    await showRun(page, `member/${state}`);
    await expect(page.locator("[data-log-notices]")).toBeVisible();
    await expect(first).toBeVisible();
    expect(await first.boundingBox(), state).toEqual(before);
    await page.getByRole("navigation", { name: "Run timeline" }).getByRole("button").first().press("Enter");
    await expectWholeRing(logs.getByRole("heading", { level: 3, name: "Find the Kuali action" }), state);
    expect(await first.boundingBox(), state).toEqual(before);
  }
  await showRun(page, "logs/answer-unclear");
  await page.getByRole("button", { name: "View data", exact: true }).press("Enter");
  await page.getByRole("button", { name: "View logs", exact: true }).press("Enter");
  await expectWholeRing(logs.locator("form"), "waiting decision");
});

for (const route of ["header", "menu"] as const) for (const input of ["mouse", "keyboard"] as const) {
  test(`View logs in the ${route} brings a waiting decision into view with the ${input}`, async ({ page }) => {
    await showRun(page, "data/waiting");
    const logs = page.getByRole("region", { name: "Run logs", exact: true });
    await logs.evaluate(node => { node.scrollTop = 0; });
    await page.getByRole("button", { name: "View data", exact: true }).click();
    await expect(page.getByRole("region", { name: "Run data", exact: true })).toBeVisible();
    if (route === "menu") await page.getByRole("button", { name: "More actions", exact: true }).click();
    const control = page.getByRole(route === "menu" ? "menuitem" : "button", { name: "View logs", exact: true });
    if (input === "mouse") await control.click();
    else await control.press("Enter");
    const decision = logs.locator("section", { has: page.locator("[data-decision-state]") });
    await expect(page.getByRole("menu")).toBeHidden();
    await expect(decision.locator("[data-decision-state]")).toBeInViewport();
    await expect.poll(() => decision.evaluate(node => node.contains(document.activeElement))).toBe(true);
  });
}

for (const viewport of DESKTOP_VIEWPORTS) {
  test(`Tab runs Search, the other view, then More in both views at ${viewport.width}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await showRun(page, "data/waiting");
    const search = page.getByRole("button", { name: "Search logs", exact: true });
    const more = page.getByRole("button", { name: "More actions", exact: true });
    const lefts: number[] = [];
    for (const name of ["View data", "View logs"]) {
      const other = page.getByRole("button", { name, exact: true });
      await search.focus();
      await page.keyboard.press("Tab");
      await expect(other).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(more).toBeFocused();
      const boxes = await Promise.all([search, other, more].map(control => control.boundingBox()));
      lefts.push(...boxes.map(box => box!.x));
      await other.press("Enter");
    }
    const [first, second, third] = lefts;
    expect(first).toBeLessThan(second);
    expect(second).toBeLessThan(third);
    expect(lefts.slice(3)).toEqual([first, second, third]);
  });

  test(`Data screenshots open from the keyboard and return focus at ${viewport.width}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await showRun(page, "data/captured");
    const data = page.getByRole("region", { name: "Run data", exact: true });
    const shots = data.getByRole("button", { name: /^Enlarge screenshot/u });
    await expect(shots).toHaveCount(4);
    await data.focus();
    await page.keyboard.press("Tab");
    await expect(shots.first()).toBeFocused();
    await expect(shots.first()).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
    await expect(shots.first()).toBeFocused();
    expect(await data.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
  });

  test(`Data loads a far screenshot when its step comes near at ${viewport.width}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await showRun(page, "data/many-captures");
    const data = page.getByRole("region", { name: "Run data", exact: true });
    const last = data.getByRole("button", { name: "Enlarge screenshot captured at 09:33:01" });
    await expect(data.getByRole("button", { name: "Enlarge screenshot captured at 09:10:01" }).locator("img")).toBeVisible();
    await expect(last).toBeAttached();
    await expect(last.locator("img")).toHaveCount(0);
    await last.focus();
    await expect(last).toBeFocused();
    await expect(last.locator("img")).toBeVisible();
    await expect(last).toBeInViewport({ ratio: 1 });
  });

  test(`Relationship keeps keyboard choices inside the menu at ${viewport.width}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await showRun(page, "review/ready");
    const field = page.getByRole("combobox", { name: "Relationship" });
    await field.press("Enter");
    const list = page.getByRole("listbox");
    await expect(list).toBeInViewport({ ratio: 1 });
    const first = list.getByRole("option", { name: "Parent", exact: true });
    await expectUncutRing(first);
    await page.keyboard.press("End");
    const last = list.getByRole("option", { name: "Other", exact: true });
    await expect(last).toBeFocused();
    await expect(last).toBeInViewport({ ratio: 1 });
    await expectUncutRing(last);
    await page.keyboard.press("Home");
    await expectUncutRing(first);
    await page.keyboard.press("Escape");
    await expect(field).toBeFocused();
  });
}
