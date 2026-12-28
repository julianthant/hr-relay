import { STATE_RULES } from "../support/helpers/dashboard/smoke/state-rules.js";
import { storyOf } from "../support/helpers/dashboard/smoke/story-catalogue.js";
import { SHELL_STORIES } from "../support/helpers/dashboard/smoke/stories/shell-stories.js";
import { RULE_PROBE_ENTRIES } from "../support/helpers/dashboard/smoke/stories/rule-probe-stories.js";
import type { Page } from "@playwright/test";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";
async function mount(page: Page, story: string, width?: number) {
  if (width !== undefined) await page.setViewportSize({ width, height: 720 });
  await page.goto("/");
  await page.evaluate(id => {
    const mount: unknown = Reflect.get(window, "mount");
    if (typeof mount !== "function") throw new Error("Missing gallery mount");
    Reflect.apply(mount, window, [{ story: id }]);
  }, story);
}
for (const width of [1024, 1440]) {
  test(`Tab reveals all refused names without moving the card at ${width}`, async ({ page }) => {
    await mount(page, "queue/interaction/refused", width);
    const title = page.locator("[data-demo-row-title]");
    const names = "Alexandria Montgomery-Rivera, Morgan Bailey, Casey Taylor";
    await expect(title).toHaveText(names);
    await expect(title).toHaveAccessibleName(names);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const before = await title.boundingBox();
    expect(before).not.toBeNull();
    await page.keyboard.press("Tab");
    await expect(title).toBeFocused();
    await expect(page.getByRole("tooltip")).toHaveText(names);
    expect(await title.boundingBox()).toEqual(before);
  });
  test(`the Mac save failure, standing rows and toast stay separate at ${width}`, async ({ page }) => {
    await mount(page, "shell/banner/combined", width);
    const field = page.locator('[data-settings-path="preferences.notifications.failures"] [role="switch"]');
    await field.click();
    const save = page.locator(".settings-save-problem");
    await expect(save).toHaveText("Settings not saved");
    const toast = page.locator('[data-slot="toast"]');
    const rows = page.locator(".workspace-notices > [data-notice]");
    await expect(rows).toHaveCount(2);
    const boxes = await Promise.all([toast, save, rows.first(), rows.last()].map(item => item.boundingBox()));
    for (const [index, box] of boxes.entries()) {
      const next = boxes[index + 1];
      expect(box).not.toBeNull();
      if (box && next) expect(box.y + box.height).toBeLessThanOrEqual(next.y);
    }
    const before = await field.boundingBox();
    await toast.click();
    await expect(toast).toHaveCount(0);
    await expect(save).toBeVisible();
    expect(await field.boundingBox()).toEqual(before);
  });
  test(`hidden sidebar clears the first notice exactly once at ${width}`, async ({ page }) => {
    await mount(page, "notifications/bell-collapsed/deletion", width);
    const controls = await page.locator(".workspace-rail").boundingBox();
    const notice = await page.locator("main [data-notice]").boundingBox();
    expect(controls && notice && notice.y >= controls.y + controls.height).toBe(true);
    await expect(page.locator(".dashboard-queue-column")).toHaveCSS("margin-top", "0px");
  });
  test(`a refusal preserves the spreadsheet failure and result position at ${width}`, async ({ page }) => {
    await mount(page, "shell/search/sheets-unavailable", width);
    await page.getByRole("button", { name: "Search", exact: true }).click();
    const run = page.locator('[data-value^="run:"]').first();
    await run.scrollIntoViewIfNeeded();
    const before = await run.boundingBox();
    expect(before).not.toBeNull();
    await run.click();
    const notice = page.locator(".search-palette-notice");
    await expect(notice).toContainText("Could not load spreadsheets");
    await expect(notice).toContainText("Could not open this run");
    expect(await run.boundingBox()).toEqual(before);
    await expect(page.getByRole("listbox").locator(".search-palette-notice")).toHaveCount(0);
  });
  test(`hidden decisions use the existing header space at ${width}`, async ({ page }) => {
    await mount(page, "shell/header/decisions", width);
    const options = page.getByRole("button", { name: /^Options/ }), title = page.locator(".queue-header-title");
    const [heading, before] = [await title.boundingBox(), await options.boundingBox()];
    expect(heading).not.toBeNull();
    expect(before).not.toBeNull();
    const decisions = page.getByRole("button", { name: "2 need you" });
    await decisions.press("Enter");
    await expect(decisions).toHaveCount(0);
    await expect(page.locator("[data-queue-batch-id]")).toHaveCount(1);
    expect(await options.boundingBox()).toEqual(before);
    expect(await title.boundingBox()).toEqual(heading);
    await options.press("Enter");
    await page.keyboard.press("End");
    await page.getByRole("menuitem", { name: /^Status/ }).press("ArrowRight");
    const menu = page.getByRole("menu", { name: "Filter by status" });
    await expect(menu.locator(".ds-menu-separator")).toHaveCount(1);
    await expect(menu.locator(".ds-menu-label")).toHaveCount(0);
    const rows = await menu.getByRole("menuitemcheckbox").evaluateAll(items => items.map(item => {
      const counts = item.querySelectorAll(".queue-options-count"), count = counts.item(0);
      if (counts.length !== 1) throw new Error(`Expected one count for ${item.textContent}`);
      const { textAlign, fontVariantNumeric } = getComputedStyle(count);
      if (!["right", "end"].includes(textAlign) || !fontVariantNumeric.includes("tabular-nums")) throw new Error(`Invalid count style for ${item.textContent}`);
      return { text: item.textContent, count: count.textContent, right: count.getBoundingClientRect().right };
    }));
    expect(rows.map(row => row.text)).toEqual(["All3", "Needs you or failed2", "Waiting on you1", "Write parked2", "Running0", "Queued0", "Failed0", "Interrupted0", "Done1", "Cancelled0"]);
    expect(rows.map(row => row.count)).toEqual(["3", "2", "1", "2", "0", "0", "0", "0", "1", "0"]);
    expect(new Set(rows.map(row => row.right)).size).toBe(1);
    await expect(menu.getByRole("menuitemcheckbox", { name: /^Needs you or failed/ })).toHaveText("Needs you or failed2");
    await expect(menu.getByRole("menuitemcheckbox", { name: /^Waiting on you/ })).toHaveText("Waiting on you1");
    await expect(menu.getByRole("menuitemcheckbox", { name: /^Write parked/ })).toHaveText("Write parked2");
  });
  test(`worker refusal keeps the panel height at ${width}`, async ({ page }) => {
    await mount(page, "sessions/bar/ready", width);
    const panel = page.locator(".session-console");
    const bounds = await panel.boundingBox();
    expect(bounds).not.toBeNull();
    const card = page.getByRole("article").first();
    const before = await card.boundingBox();
    expect(before).not.toBeNull();
    expect(before?.height).toBe(195);
    const lastChip = card.getByRole("listitem").last();
    await expect(card.getByRole("listitem")).toHaveCount(3);
    const chip = await lastChip.boundingBox();
    const divider = await card.locator("footer").boundingBox();
    if (!chip || !divider) throw new Error("Missing browser chip or worker footer");
    expect(divider.y - chip.y - chip.height).toBe(12);
    for (const story of ["sessions/bar/loading", "sessions/combination/adding-empty", "sessions/combination/all-states", "sessions/combination/wide",
      "sessions/operation/pending", "sessions/operation/confirmed", "sessions/operation/refused"]) {
      await mount(page, story);
      expect(await panel.boundingBox()).toEqual(bounds);
      const footers = await panel.locator("footer").evaluateAll(rows => rows.map(row => row.getBoundingClientRect().top));
      if (story !== "sessions/bar/loading") expect([...new Set(footers)]).toEqual([divider.y]);
      if (story === "sessions/combination/wide") await expect(card.getByRole("listitem")).toHaveCount(5);
      if (story === "sessions/operation/pending") {
        await expect(card.getByRole("status")).toHaveText("Pausing the worker…");
        await expect(card.getByRole("button", { name: "Pause" })).toBeDisabled();
      }
      if (story === "sessions/operation/confirmed") await expect(card.getByRole("status")).toHaveText("Worker paused.");
    }
    await expect(card.getByRole("alert")).toHaveText("Review the current state");
    expect(await card.boundingBox()).toEqual(before);
  });
}
test("a failed copy sits in front of two result toasts", async ({ page }) => {
  await mount(page, "sessions/toast/error-stack");
  const stack = page.locator("[data-ds-toast-state]");
  await expect(stack).toHaveCount(3);
  await expect(stack.first()).toHaveAttribute("role", "alert");
  await expect(stack.first()).toHaveText("Could not copy link");
  await expect(stack.first()).toHaveCSS("--toast-index", "0");
  await expect(stack.nth(1)).toHaveText("Worker removed");
  await expect(stack.nth(2)).toHaveText("Workers added");
});
test("a combobox popup inside another dialog still owes focus to its trigger", async ({ page, diagnostics }) => {
  const storyId = "shell/search/results";
  const story = storyOf(SHELL_STORIES, storyId);
  await page.setContent('<div role="dialog"><input role="combobox" aria-label="City" aria-expanded="true" aria-controls="cities">'
    + '<div role="listbox" id="cities" aria-label="Cities"><div role="option" id="one">Paris</div></div><button>Cancel</button></div>');
  await page.evaluate(() => {
    document.addEventListener("keydown", event => {
      if (event.key !== "Escape") return;
      document.getElementById("cities")!.remove();
      document.querySelector("input")!.setAttribute("aria-expanded", "false");
      document.querySelector("button")!.focus();
    });
  });
  await page.locator("input").focus();
  const found = await STATE_RULES["named-and-focusable"].check({ page, storyId, story, diagnostics, dialogShapes: new Map() });
  await expect(page.getByRole("listbox")).toHaveCount(0);
  expect(found).toContain("Escape did not return focus to the popup trigger");
});
test("Search activates a filter and clears and closes from the field by keyboard", async ({ page }) => {
  await mount(page, "shell/search/results");
  const search = page.getByRole("button", { name: "Search", exact: true });
  await search.press("Enter");
  const field = page.getByRole("combobox");
  await expect(field).toBeFocused();
  const actions = page.getByRole("button", { name: "Actions", exact: true });
  const all = page.getByRole("button", { name: "All", exact: true });
  const runs = page.locator('[data-value^="run:"]');
  await expect(runs.first()).toBeVisible();
  await expect(actions).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Tab");
  await expect(all).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(actions).toBeFocused();
  await page.keyboard.press("Space");
  await expect(actions).toHaveAttribute("aria-pressed", "true");
  await expect(field).toBeFocused();
  await expect(runs).toHaveCount(0);
  await expect(page.locator('[data-value^="action:"]').first()).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(all).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(all).toHaveAttribute("aria-pressed", "true");
  await expect(field).toBeFocused();
  await expect(runs.first()).toBeVisible();
  await page.keyboard.type("start");
  await expect(field).toHaveValue("start");
  await page.keyboard.press("Escape");
  await expect(field).toHaveValue("");
  await expect(field).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(search).toBeFocused();
});
async function openFromShortcut(page: Page) {
  await mount(page, "shell/search/results");
  await page.evaluate(() => {
    const button = document.createElement("button");
    button.id = "shortcut-source";
    button.textContent = "Workflows";
    document.body.append(button);
    button.focus();
  });
  const previous = page.getByRole("button", { name: "Workflows", exact: true });
  await expect(previous).toBeFocused();
  await page.keyboard.press("/");
  await expect(page.getByRole("combobox")).toBeFocused();
  return previous;
}
for (const state of ["removed", "disabled", "hidden"]) {
  test(`Search restores focus when the shortcut opener is ${state}`, async ({ page }) => {
    await openFromShortcut(page);
    await page.locator("#shortcut-source").evaluate((button, change) => {
      if (change === "removed") button.remove();
      else button.setAttribute(change, "");
    }, state);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Search", exact: true })).toBeFocused();
  });
}
test("a new Search shortcut from the background forgets the previous opener", async ({ page }) => {
  const previous = await openFromShortcut(page);
  await page.keyboard.press("Escape");
  await expect(previous).toBeFocused();
  await previous.blur();
  await page.keyboard.press("/");
  await expect(page.getByRole("combobox")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Search", exact: true })).toBeFocused();
});
test("a narrowed spread cannot hide a React click on a submenu", async ({ page, diagnostics }) => {
  const storyId = "probe/popup/click";
  const story = storyOf(RULE_PROBE_ENTRIES, storyId);
  await mount(page, storyId);
  await page.getByRole("button", { name: "Options" }).press("Enter");
  await page.getByRole("menuitem", { name: "Date" }).press("ArrowRight");
  const menu = page.getByRole("menu", { name: "Pick a date" });
  await expect(menu).toBeVisible();
  await expect(menu).not.toHaveAttribute("data-queue-calendar");
  await menu.dispatchEvent("click");
  await expect(page).toHaveTitle("Clicked shell");
  const found = await STATE_RULES["named-and-focusable"].check({ page, storyId, story, diagnostics, dialogShapes: new Map() });
  expect(found).toContain('"Pick a date" cannot be reached with the keyboard');
});
async function plantListFault(page: Page, fault: string) {
  const field = page.getByRole("combobox");
  if (fault === "entry") await field.evaluate(input => input.removeAttribute("aria-activedescendant"));
  if (fault === "stale") {
    const before = await field.getAttribute("aria-activedescendant");
    if (!before) throw new Error("Missing initial selection");
    await page.getByRole("button", { name: "Runs", exact: true }).click();
    await field.evaluate((input, id) => input.setAttribute("aria-activedescendant", id), before);
  }
  if (fault === "selected") await page.getByRole("option", { selected: true }).evaluate(row => row.setAttribute("aria-selected", "false"));
  if (fault === "controls") await field.evaluate(input => input.addEventListener("keydown", () => input.setAttribute("aria-controls", "missing"), { once: true }));
  if (fault === "scroll") await page.addStyleTag({ content: ".search-palette-list { overflow: clip !important }" });
  if (fault === "up") {
    await page.addStyleTag({ content: "body[data-up] [role=option] { background: transparent !important }" });
    await field.evaluate(input => input.addEventListener("keydown", event => {
      document.body.toggleAttribute("data-up", event instanceof KeyboardEvent && event.key === "ArrowUp");
    }));
  }
  if (fault === "pair") await field.evaluate(input => {
    const list = document.getElementById(input.getAttribute("aria-controls")!)!;
    const second = list.cloneNode(false);
    const other = input.cloneNode(false);
    if (!(second instanceof HTMLElement && other instanceof HTMLElement)) throw new Error("Missing pair");
    second.id = "other-results";
    other.id = "other-field";
    other.setAttribute("aria-controls", second.id);
    list.after(other, second);
  });
}
for (const [fault, expected] of [
  ["selected", /active descendant is not an available option/u],
  ["controls", /Search requires one field and one results list/u],
  ["entry", /active descendant is not an available option/u],
  ["stale", /active descendant is not an available option/u],
  ["scroll", /outside the visible list/u],
  ["up", /ArrowUp.*shows no active state/u],
  ["pair", /Search requires one field and one results list/u],
  ["grid", /"Pick a date" cannot be reached with the keyboard/u],
  ["chip", /"Runs" cannot be reached with the keyboard/u],
  ["option", /shows no active state/u],
  ["return", /Escape did not return focus to the dialog opener/u],
  ["handler", /"Pick a date" cannot be reached with the keyboard/u],
] as const) {
  test(`shell/focus detects a broken ${fault}`, async ({ page, diagnostics }) => {
    const storyId = fault === "handler" || fault === "grid" ? "shell/header/date-open" : "shell/search/results";
    const story = storyOf(SHELL_STORIES, storyId);
    await mount(page, storyId);
    await story.play?.(page);
    await expect(page.locator(story.ready!)).toBeVisible();
    if (fault === "grid") await page.locator(".ds-calendar").evaluate(calendar => {
      const seats = document.createElement("div");
      seats.innerHTML = '<div role="grid" aria-label="Seats"><button role="button">Seat one</button></div>';
      calendar.replaceWith(seats);
      seats.querySelector("button")!.focus();
    });
    if (storyId === "shell/search/results") await plantListFault(page, fault);
    if (fault === "chip") await page.getByRole("button", { name: "Runs", exact: true }).evaluate(button => button.setAttribute("tabindex", "-1"));
    if (fault === "option") await page.addStyleTag({ content: '[role=option] { background: transparent !important }' });
    if (fault === "return") await page.locator('[aria-haspopup="dialog"]').evaluate(button => button.setAttribute("disabled", ""));
    if (fault === "handler") await page.getByRole("menu", { name: "Pick a date" }).evaluate(menu => {
      if (menu instanceof HTMLElement) menu.onclick = () => menu.remove();
    });
    const found = await STATE_RULES["named-and-focusable"].check({ page, storyId, story, diagnostics, dialogShapes: new Map() });
    expect(found.join("\n")).toMatch(expected);
  });
}
