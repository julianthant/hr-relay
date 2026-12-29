import type { Locator, Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, SEEDED_PREFERENCE_WRITE, test } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";

test.use({ scenario: "live-lifecycle" });

const FRAMES = join(import.meta.dirname, ".output/states/queue-layout-frames");
const VIEWPORTS = [{ width: 1280, height: 720 }, { width: 1600, height: 900 }] as const;

for (const viewport of VIEWPORTS) {
  test.describe(`queue layout at ${String(viewport.width)}x${String(viewport.height)}`, () => {
    test.use({ viewport });

    test("Options closes on Escape and returns focus; the sidebar + shows on focus; Start run opens with its workflow list", async ({ dashboard, failures, page }) => {
      failures.allow(SEEDED_PREFERENCE_WRITE, "the seeded backend cannot save the chosen workflow");
      mkdirSync(FRAMES, { recursive: true });
      await dashboard.open();
      const shot = (name: string) => page.screenshot({ path: join(FRAMES, `${name}-${String(viewport.width)}.png`), animations: "disabled" });
      await shot("main");

      await checkOptions(page, shot);

      await page.locator(".workflow-rail-item").first().hover();
      await shot("sidebar-hover");
      const plus = page.locator(".workflow-rail-start").first();
      await plus.focus();
      await expect(plus).toBeVisible();
      await expect(plus).toBeFocused();
      await shot("sidebar-focus");

      await page.getByRole("button", { name: "Start run", exact: true }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("navigation", { name: "Workflow" })).toBeVisible();
      await shot("start-run");
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
    });
  });
}

test("hovering, focusing and selecting a run move no other row", async ({ dashboard, page }) => {
  await dashboard.open();
  const rows = dashboard.queue.locator('[role="group"]:has(> [data-queue-open])');
  const places = () => dashboard.queue.locator("[data-queue-scroll]").evaluate(list => {
    const top = list.getBoundingClientRect().top - list.scrollTop;
    return [...list.querySelectorAll("[data-queue-band], [data-queue-body]")].map(line => {
      const box = line.getBoundingClientRect();
      return [Math.round(box.top - top), Math.round(box.height)];
    });
  });
  await expect(rows.first()).toBeVisible();
  const before = await places();
  for (const row of (await rows.all()).slice(0, 4)) {
    await row.hover();
    expect(await places()).toEqual(before);
    await row.locator("[data-queue-open]").press("Enter");
    await expect(row).toHaveAttribute("data-selected", "");
    expect(await places()).toEqual(before);
  }
  await page.mouse.move(0, 0);
  expect(await places()).toEqual(before);
});

type Shot = (name: string) => Promise<unknown>;

async function checkDate(page: Page, menu: Locator, shot: Shot) {
  const date = menu.getByRole("menuitem", { name: /^Date/ });
  await date.focus();
  await page.keyboard.press("ArrowRight");
  const calendar = page.getByRole("menu", { name: "Pick a date" });
  await expect(calendar).toBeVisible();
  await expect(calendar.locator('[role="gridcell"] :focus, [role="gridcell"]:focus')).toHaveCount(1);
  await expect(calendar).toHaveCSS("width", "270px");
  await expect(calendar.locator("th")).toHaveText(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]);
  await expect(calendar.locator('[role="gridcell"] :focus, [role="gridcell"]:focus')).toHaveCSS("width", "36px");
  await shot("options-date");
  await expect(calendar.getByRole("button", { name: "Today", exact: true })).toHaveCount(0);
  await expect.poll(() => calendar.evaluate(menu => Math.round(
    menu.getBoundingClientRect().bottom - menu.querySelector(".ds-calendar")!.getBoundingClientRect().bottom,
  ))).toBe(9);
  const today = calendar.getByRole("button", { name: /Last available date$/ });
  const chosenDay = page.locator(".queue-header-day");
  await expect(today).toHaveCSS("font-size", "14px");
  await expect(today).toHaveAccessibleName(/ selected, Last available date$/);
  await expect(calendar.getByRole("button", { name: "Next month", exact: true })).toBeDisabled();
  await page.keyboard.press("ArrowRight");
  await expect(today).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Enter");
  await expect(date).not.toContainText("Today");
  await expect(chosenDay).toHaveCount(1);
  await page.keyboard.press("ArrowRight");
  await expect(today).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(date).toContainText("Today");
  await expect(chosenDay).toHaveCount(0);
  await expect(today).toHaveAccessibleName(/ selected, Last available date$/);
  await page.keyboard.press("Escape");
  await expect(calendar).toHaveCount(0);
  await expect(date).toBeFocused();
}

async function checkMenuText(menu: Locator) {
  const rows = menu.locator('[role^="menuitem"], .queue-options-value, .queue-options-count');
  await expect(rows.first()).toBeVisible();
  const mismatches = await rows.evaluateAll(nodes => nodes.flatMap(node => {
    const { fontSize, lineHeight } = getComputedStyle(node);
    const clipped = node.scrollWidth > node.clientWidth;
    return fontSize === "14px" && lineHeight === "20px" && !clipped ? [] : [{ text: node.textContent, fontSize, lineHeight, clipped }];
  }));
  expect(mismatches).toEqual([]);
}

async function checkOptions(page: Page, shot: Shot) {
  const options = page.getByRole("button", { name: /^Options/ });
  await expect(page.getByRole("menu", { name: "Queue options" })).toHaveCount(0);
  await options.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu", { name: "Queue options" });
  await expect(menu).toBeVisible();
  for (const label of ["Filters", "Arrangement"]) await expect(menu.getByText(label, { exact: true })).toHaveCSS("font-size", "11px");
  await checkMenuText(menu);
  await shot("options");
  await expect(page.getByRole("complementary", { name: "Workspace" }).getByRole("button", { name: "Log out" })).toHaveCount(0);

  await checkDate(page, menu, shot);
  for (const [name, label, frame] of [[/^Group by/, "Group by", "options-group"], [/^Sort by/, "Sort by", "options-sort"], [/^Status/, "Filter by status", "options-status"]] as const) {
    if (await menu.count() === 0) { await options.focus(); await page.keyboard.press("Enter"); }
    await menu.getByRole("menuitem", { name }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("menu", { name: label })).toBeVisible();
    await checkMenuText(page.getByRole("menu", { name: label }));
    await shot(frame);
    if (frame === "options-status") await expect(page.getByRole("menuitemcheckbox", { name: /^Waiting on you/ })).toBeVisible();
    if (frame === "options-group") {
      await expect(page.getByRole("menu", { name: label }).getByRole("menuitemradio")).toHaveText(["None", "Status", "Run type", "Started by"]);
      await page.keyboard.press("End");
      await page.keyboard.press("Enter");
      await expect(page.locator('[data-queue-band^="value:"]').first()).toHaveText(/^(Assistant|You)\d+$/u);
      await shot("grouped-by-started-by");
    }
    if (frame === "options-sort") await page.getByRole("menu", { name: label }).getByRole("menuitemradio", { name: "Oldest first" }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu", { name: label })).toHaveCount(0);
  }
  if (await menu.count() === 0) { await options.focus(); await page.keyboard.press("Enter"); }
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(options).toBeFocused();

  await expect(options).toHaveAccessibleName("Options, 2 changed");
  await shot("options-badge");

  await options.press("Enter");
  await menu.getByRole("menuitem", { name: "Reset to defaults" }).click();
  await page.keyboard.press("Escape");
  await expect(options).toHaveAccessibleName("Options");
}
