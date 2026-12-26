import { recordMoves } from "./interaction-probes.js";
import type { Locator } from "@playwright/test";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";
import { STATE_RULES } from "../support/helpers/dashboard/smoke/state-rules.js";
import { CATALOGUE } from "../support/helpers/dashboard/smoke/stories/catalogue.js";

const id = "sessions/toast/stack";

test("three toasts expanded by keyboard focus stay clear of the Sessions panel", async ({ mount, page, diagnostics }) => {
  const entry = CATALOGUE.find(item => item.id === id);
  if (entry === undefined) throw new Error(`the catalogue has no story ${id}`);
  await mount(id);
  await expect(page.locator('[data-slot="toast"]')).toHaveCount(3);
  await page.locator('[data-slot="toast"]').first().focus();
  await expect(page.locator('[data-slot="toast"][data-expanded]').first()).toBeVisible();
  await page.waitForTimeout(600);
  const context = { page, storyId: id, story: entry.story, diagnostics, dialogShapes: new Map() };
  expect(await STATE_RULES["toast-placement"].check(context)).toEqual([]);
});

test("a shortened name leaves no gap before the words after it", async ({ mount, page }) => {
  await mount("sessions/toast/stack-named");
  const names = page.locator('[data-slot="toast"] span', { hasText: /…$/u });
  await expect(names.first()).toBeAttached();
  const gaps = await names.evaluateAll(nodes => nodes.map(node => {
    const text = document.createRange();
    text.selectNodeContents(node);
    return (node.nextElementSibling?.getBoundingClientRect().left ?? Infinity) - text.getBoundingClientRect().right;
  }));
  for (const gap of gaps) expect(Math.abs(gap)).toBeLessThan(1);
});

test("toasts enter and leave upward and stay above their resting place with motion on", async ({ mount, page }) => {
  await mount("probe/motion/toast");
  await expect(page.locator("html")).toHaveAttribute("data-motion", "on");
  const moves = await recordMoves(page);
  const toasts = page.locator('[data-slot="toast"]');
  for (let count = 1; count <= 3; count += 1) {
    await page.getByRole("button", { name: "Raise toast" }).click();
    await expect(toasts).toHaveCount(count);
    await settled(toasts);
  }
  for (const title of ["Result 3", "Result 2", "Result 1"]) {
    const toast = toasts.filter({ hasText: title });
    await toast.press("Enter");
    await expect(toast).toHaveCount(0);
    await settled(toasts);
  }
  const seen = await moves.jsonValue();
  for (const phase of ["enter", "exit"]) {
    const ran = seen.filter(move => move.phase === phase);
    expect(ran.length, `${phase} transitions ran`).toBeGreaterThanOrEqual(3);
    expect(ran.filter(move => !(move.above > 20)), `every ${phase} moves in from or out to above`).toEqual([]);
  }
  expect(seen.filter(move => !(move.below <= 1) || move.overPanel), "no toast passes below its resting place or over the Sessions panel").toEqual([]);
});

function settled(toasts: Locator) {
  return expect.poll(() => toasts.evaluateAll(shown => shown.filter(toast => toast.hasAttribute("data-starting-style") || toast.getAnimations().length > 0).length), { message: "the toasts never came to rest" }).toBe(0);
}

test("a result on first render reveals its full shortened name on focus", async ({ mount, page }) => {
  await mount("probe/options/long");
  const toast = page.locator('[data-slot="toast"]');
  await expect(toast).toBeVisible();
  await expect(toast.locator('[data-slot="toast-title"]')).toHaveText(/^Operations.*… added$/u);
  await page.keyboard.press("Tab");
  await toast.focus();
  await expect(page.getByRole("tooltip")).toHaveText(`${"OperationsAndAdministration".repeat(6)} added`);
});
