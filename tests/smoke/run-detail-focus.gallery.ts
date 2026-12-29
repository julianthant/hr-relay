import type { Locator, Page } from "@playwright/test";
import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

async function showRun(page: Page, story: string) {
  await page.goto("/");
  await updateRun(page, story);
}

async function updateRun(page: Page, story: string) {
  await page.evaluate(id => {
    const render: unknown = Reflect.get(window, "mount");
    if (typeof render !== "function") throw new Error("Missing gallery mount");
    Reflect.apply(render, window, [{ story: `run-panel/${id}` }]);
  }, story);
}

const textLines = (locator: Locator) => locator.evaluate(node => {
  const tops = [...node.childNodes].filter(child => child instanceof Text).flatMap(text => {
    const range = document.createRange();
    range.selectNodeContents(text);
    return Array.from(range.getClientRects(), line => line.top);
  });
  return new Set(tops).size;
});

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

  test(`Tab wraps from the transaction answer to the original Jump to latest at ${viewport.width}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await showRun(page, "found/selected");
    const selected = page.getByRole("radio", { name: "Select transaction T009000001" });
    await selected.check();
    await expect(selected).toBeFocused();
    const latest = page.getByRole("button", { name: "Jump to latest" });
    await expect(latest).toBeVisible();
    const original = await latest.elementHandle();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Saved in UCPath Answer" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("textbox", { name: "Transaction number" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Saved as T009000001" })).toBeFocused();
    const lastStep = page.getByRole("group", { name: "Finalize document · Upcoming" });
    for (let i = 0; i < 30 && !await lastStep.evaluate(node => node === document.activeElement); i++) {
      await page.keyboard.press("Tab");
    }
    await expect(lastStep).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(latest).toBeFocused();
    await expect(latest).toBeInViewport({ ratio: 1 });
    expect(await original.evaluate(node => node === document.activeElement)).toBe(true);
    await page.keyboard.press("Enter");
    const logs = page.getByRole("region", { name: "Run logs", exact: true });
    await expect(logs).toBeFocused();
    await expect(latest).toBeHidden();
    await expect.poll(() => logs.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(1);
  });

  test(`Jump to latest survives tabbing through a selected transaction at ${viewport.width}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await showRun(page, "found/selected");
    const selected = page.getByRole("radio", { name: "Select transaction T009000001" });
    await selected.check();
    await expect(selected).toBeFocused();
    const logs = page.getByRole("region", { name: "Run logs", exact: true });
    const latest = page.getByRole("button", { name: "Jump to latest" });
    await expect(latest).toBeVisible();
    const original = await latest.elementHandle();
    for (let i = 0; i < 30 && !await original.evaluate(node => node === document.activeElement); i++) {
      expect(await logs.evaluate(node => node.contains(document.activeElement))).toBe(true);
      await page.keyboard.press("Shift+Tab");
    }
    await expect(latest).toBeFocused();
    expect(await original.evaluate(node => node === document.activeElement)).toBe(true);
    await page.keyboard.press("Tab");
    await expect(logs).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    expect(await original.evaluate(node => node === document.activeElement)).toBe(true);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("region", { name: "Run logs", exact: true })).toBeFocused();
    await expect(latest).toBeHidden();
  });

  for (const story of ["after-append", "long-run"]) {
    test(`Tab keeps the original screenshot trigger in ${story} at ${viewport.width}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await showRun(page, `member/${story}`);
      const first = page.getByRole("button", { name: "Enlarge screenshot captured at 09:00:01" });
      const original = await first.elementHandle();
      const logs = page.getByRole("region", { name: "Run logs", exact: true });
      const sections = logs.locator("section");
      expect(await sections.count()).toBeLessThan(30);
      const gap = logs.getByRole("group", { name: "09:01:01 Read record 61", exact: true });
      await expect(gap.getByRole("group", { name: "Entries 1 to 1 of 1", exact: true })).toBeAttached();
      await logs.press("Tab");
      await expect(first).toBeFocused();
      await expect(first).toBeVisible();
      await expect(first).toBeInViewport({ ratio: 1 });
      expect(await original.evaluate(node => node === document.activeElement)).toBe(true);
      expect(await sections.count()).toBeLessThan(30);
      const second = page.getByRole("button", { name: "Enlarge screenshot captured at 09:02:01" });
      const adjacent = await second.elementHandle();
      await page.keyboard.press("Tab");
      await expect(second).toBeFocused();
      await expect(second).toBeVisible();
      await expect(second).toBeInViewport({ ratio: 1 });
      expect(await adjacent.evaluate(node => node === document.activeElement)).toBe(true);
      expect(await sections.count()).toBeLessThan(30);
      await page.keyboard.press("Shift+Tab");
      await expect(first).toBeFocused();
      await expect(first).toBeVisible();
      await expect(first).toBeInViewport({ ratio: 1 });
      expect(await original.evaluate(node => node === document.activeElement)).toBe(true);
      expect(await sections.count()).toBeLessThan(30);
    });
  }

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

  test(`the viewer keeps its compared screenshot, says when one is gone and closes to a visible place at ${viewport.width}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await showRun(page, "data/same-second");
    const data = page.getByRole("region", { name: "Run data", exact: true });
    const opener = data.getByRole("button", { name: "Enlarge screenshot captured at 09:12:01, UCPath Browser 1 of 2", exact: true });
    await expect(data.locator("figcaption", { hasText: "Before submit" })).toContainText("09:12:01");
    await opener.press("Enter");
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Compare captures", exact: true }).press("Enter");
    const alts = () => dialog.locator(".log-viewer-image").evaluateAll(images => images.map(image => image.getAttribute("alt")));
    const caption = dialog.locator(".log-viewer-caption");
    const compared = ["Open form for Alex Morgan", "Filled form for Alex Morgan"];
    await expect.poll(alts).toEqual(compared);
    const before = await caption.boundingBox();
    await updateRun(page, "data/same-second-moved");
    await expect(dialog.getByText("5 captures", { exact: true })).toBeVisible();
    expect(await alts()).toEqual(compared);
    await expect(caption.getByRole("status")).toBeEmpty();
    await updateRun(page, "data/same-second-gone");
    await expect(caption.getByRole("status")).toHaveText("Previous screenshot no longer available");
    expect(await alts()).toEqual([compared[0], "Termination form for Alex Morgan"]);
    expect((await caption.boundingBox())?.height).toBe(before?.height);
    await updateRun(page, "data/same-second-not-refreshed");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("region", { name: "Selected run logs", exact: true })).toBeFocused();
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
    await showRun(page, "review-notice/field-menu");
    const field = page.getByRole("combobox", { name: "Relationship" });
    await field.press("Enter");
    const list = page.getByRole("listbox");
    await expect(list).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("End");
    const last = list.getByRole("option", { name: "Other", exact: true });
    await expect(last).toBeFocused();
    await expect(last).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await expect(field).toBeFocused();
  });
}

test("the viewer keeps its position, notice and comparison control on one line at 820", async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 760 });
  await showRun(page, "data/same-second");
  await page.getByRole("button", { name: "Enlarge screenshot captured at 09:12:01, UCPath Browser 1 of 2", exact: true }).press("Enter");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Compare captures", exact: true }).press("Enter");
  const caption = dialog.locator(".log-viewer-caption");
  const comparison = caption.getByRole("combobox", { name: "Comparison capture", exact: true });
  await expect(comparison).toBeVisible();
  await expect(dialog.getByRole("button", { name: "UCPath Browser 1 of 2, captured at 09:12:01", exact: true })).toHaveAttribute("aria-pressed", "true");
  const before = await caption.boundingBox();
  await updateRun(page, "data/same-second-gone");
  const notice = caption.getByRole("status");
  await expect(notice).toHaveText("Previous screenshot no longer available");
  expect((await caption.boundingBox())?.height).toBe(before?.height);
  for (const text of [notice, caption.locator("label"), dialog.getByText("1 / 3", { exact: true })]) expect(await textLines(text)).toBe(1);
  const chosen = comparison.getByText("UCPath · Before submit", { exact: true });
  expect(await chosen.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  for (const row of [caption, dialog.locator(".log-viewer-toolbar")]) {
    expect(await row.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  }
});
