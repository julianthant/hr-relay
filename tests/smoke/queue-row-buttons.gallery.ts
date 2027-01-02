import type { Locator, Page } from "@playwright/test";
import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, saveStateFrame, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

const STORY = "queue/row/buttons";
const COMPLETED = "queue/interaction/completed-member";
const COMPLETED_NAME = "Synthetic Sam, Person Lookup, done";
const CANCELLED = "queue/interaction/cancelled-member";
const CANCELLED_NAME = "Synthetic Alex, Person Lookup, cancelled";
const CANCELLED_IN_RUN_GROUP = "queue/interaction/cancelled-group-member";
const RUNNING = "Alexandria Montgomery-Rivera, rehire eligibility";

const shownButtons = (page: Page) => page.locator("[data-queue-row-actions]")
  .evaluateAll(groups => groups.filter(group => getComputedStyle(group).opacity === "1")
    .flatMap(group => [...group.querySelectorAll("button")].map(button => button.getAttribute("aria-label"))));
const rowOf = (page: Page, title: string) =>
  page.locator('[role="group"]:has(> [data-queue-open])', { has: page.locator("[data-demo-row-title]", { hasText: title }) });

const edges = (part: Locator) => part.evaluate(node => {
  const { left, right } = node.getBoundingClientRect();
  return [right, left] as const;
});

const shownFacts = (row: Locator) => row.locator("[data-queue-facts]").evaluate(line => {
  const { left, right } = line.getBoundingClientRect();
  const shown = [...line.children].filter(part => part.checkVisibility({ visibilityProperty: true })).map(part => ({ text: part.textContent, box: part.getBoundingClientRect() }));
  return { text: shown.map(({ text, box }) => box.right <= right + 1 ? text : `cut: ${text}`).join(""), indent: shown[0] === undefined ? undefined : shown[0].box.left - left };
});

const factsLineHeight = (row: Locator) => row.evaluate(card => {
  const facts = card.querySelector("[data-queue-facts]");
  const line = card.querySelector("[data-queue-text]");
  if (!facts || !line) throw new Error("the card has no facts or no line");
  return line.getBoundingClientRect().top - facts.getBoundingClientRect().top;
});

const markColumns = (page: Page) => page.locator("[data-queue-members] table")
  .evaluateAll(tables => tables.map(table => new Set([...table.querySelectorAll("[data-queue-member-word]")].map(word => word.getBoundingClientRect().x)).size));

const recordTaps = (page: Page) => page.evaluate(() => {
  document.addEventListener("click", event => {
    const button = event.target instanceof Element ? event.target.closest("button") : null;
    document.body.dataset.tapped = button?.getAttribute("aria-label") ?? "row";
  }, true);
});

const boxes = (page: Page) => page.locator("[data-queue-body], [data-demo-row-title], [data-queue-line], [data-queue-members] tr, [data-queue-member-word]")
  .evaluateAll(parts => parts.map(part => {
    const box = part.getBoundingClientRect();
    return [box.x, box.y, box.width, box.height];
  }));

async function selectAndReach(row: Element) {
  const buttons = row.querySelector("[data-queue-row-actions]");
  const button = buttons?.querySelector("button");
  if (!buttons || !button) throw new Error("the running row has no buttons");
  const box = button.getBoundingClientRect();
  const reached = () => document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest("button") === button;
  const resting = reached();
  row.closest(".queue-row")?.setAttribute("data-selected", "");
  const atOnce = { shown: getComputedStyle(buttons).opacity, reached: reached() };
  const waits = buttons.getAnimations();
  const delays = waits.map(wait => wait.effect?.getTiming().delay);
  await Promise.all(waits.map(wait => wait.finished));
  return { resting, atOnce, delays, later: reached() };
}

async function reachButtonsByKeyboard(page: Page, row: Locator, resting: Awaited<ReturnType<typeof boxes>>) {
  await row.locator("[data-queue-open]").focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  expect(await shownButtons(page)).toEqual(["Pause", "Cancel run"]);
  await page.keyboard.press("Tab");
  await expect(row.locator("[data-demo-row-link]")).toBeFocused();
  expect(await shownButtons(page)).toEqual(["Pause", "Cancel run"]);
  await page.keyboard.press("Tab");
  await expect(row.getByRole("button", { name: "Pause" })).toBeFocused();
  await page.keyboard.press("Tab");
  const cancel = row.getByRole("button", { name: "Cancel run" });
  await expect(cancel).toBeFocused();
  expect(await boxes(page)).toEqual(resting);
  await cancel.blur();
  await expect.poll(() => shownButtons(page)).toEqual([]);
  await cancel.focus();
  await expect(cancel, "a closing dialog can give the focus back").toBeFocused();
  expect(await shownButtons(page)).toEqual(["Pause", "Cancel run"]);
}

const ENDED_ACTIONS = ["Rerun", "Delete run"];
const YIELDED_MARKS = [
  { member: "completed batch", story: COMPLETED, name: COMPLETED_NAME, word: "Done", actions: ENDED_ACTIONS },
  { member: "completed run group", story: STORY, name: "Alvarez, Maria, Person Lookup, done", word: "Done", actions: ENDED_ACTIONS },
  { member: "cancelled batch", story: CANCELLED, name: CANCELLED_NAME, word: "Cancelled", actions: ENDED_ACTIONS },
  { member: "cancelled, delete-only batch", story: COMPLETED, name: CANCELLED_NAME, word: "Cancelled", actions: ["Delete run"] },
];
const WARNED_MARKS = [
  { story: COMPLETED, name: "Synthetic Quinn, Person Lookup, done", word: "Done", actions: ENDED_ACTIONS },
  { story: CANCELLED, name: "Synthetic Drew, Person Lookup, cancelled", word: "Cancelled", actions: ENDED_ACTIONS },
];
const KEPT_MARKS = [
  ...WARNED_MARKS,
  { story: COMPLETED, name: "Synthetic Casey, Person Lookup, done", word: "Done", actions: [] },
  { story: COMPLETED, name: "Synthetic Ivy, Person Lookup, failed", word: "Failed", actions: ENDED_ACTIONS },
  { story: COMPLETED, name: "Synthetic Max, Person Lookup, done with warnings", word: "Done", actions: ENDED_ACTIONS },
  { story: CANCELLED, name: "Synthetic Robin, Person Lookup, cancelled", word: "Cancelled", actions: [] },
  { story: CANCELLED_IN_RUN_GROUP, name: CANCELLED_NAME, word: "Cancelled", actions: ["Delete run"] },
];
const UNCLEAR_SAVES = [
  { warning: "no warning", name: "Synthetic Jules, Person Lookup, unclear save" },
  { warning: "a warning", name: "Synthetic Noor, Person Lookup, unclear save" },
];
const nameButton = (scope: Page | Locator, name: string) => scope.getByRole("button", { name, exact: true });
const memberNamed = (page: Page, name: string) => page.getByRole("row").filter({ has: nameButton(page, name) });

async function expectMarkAtRest(page: Page, member: Locator, word: string) {
  const status = member.locator("[data-queue-member-word]");
  await expect(status).toHaveText(word);
  await expect(status).toBeVisible();
  await expect(status.locator("svg")).toBeVisible();
  await expect.poll(() => shownButtons(page)).toEqual([]);
}

type YieldedMark = Pick<typeof YIELDED_MARKS[number], "name" | "actions">;

async function expectOnlyActions(page: Page, member: Locator, { name, actions }: YieldedMark) {
  await expect.poll(() => shownButtons(page)).toEqual(actions);
  await expect(member.locator("[data-queue-member-word]")).toBeHidden();
  await expect(member.locator("[data-queue-member-word] svg")).toHaveCSS("visibility", "hidden");
  await expect(nameButton(member, name), "a screen reader still hears the status").toBeVisible();
}

for (const viewport of DESKTOP_VIEWPORTS) {
  for (const { member: kind, story, name, word, actions } of YIELDED_MARKS) {
    test(`a ${kind} member yields its ${word} mark to actions at ${viewport.width}`, async ({ mount, page }) => {
      await page.setViewportSize(viewport);
      await mount(story);
      const member = memberNamed(page, name);
      await expectMarkAtRest(page, member, word);
      const resting = await boxes(page);
      await member.hover();
      await expectOnlyActions(page, member, { name, actions });
      expect(await boxes(page)).toEqual(resting);
      await page.mouse.move(0, 0);
      await expectMarkAtRest(page, member, word);
      await nameButton(member, name).focus();
      await page.keyboard.press("Tab");
      const first = member.getByRole("button", { name: actions[0] });
      await expect(first).toBeFocused();
      await expectOnlyActions(page, member, { name, actions });
      expect(await boxes(page)).toEqual(resting);
      await first.blur();
      await expectMarkAtRest(page, member, word);
    });
  }

  test(`other results, a warning and a member without actions keep their mark at ${viewport.width}`, async ({ mount, page }) => {
    await page.setViewportSize(viewport);
    for (const { story, name, word, actions } of KEPT_MARKS) {
      await page.mouse.move(0, 0);
      await mount(story);
      const status = memberNamed(page, name).locator("[data-queue-member-word]");
      await expect(status).toHaveText(word);
      await expect(status).toBeVisible();
      await memberNamed(page, name).hover();
      await expect.poll(() => shownButtons(page)).toEqual(actions);
      await expect(status.locator("svg")).toBeVisible();
    }
  });

  for (const { story, name, word, actions } of WARNED_MARKS) {
    test(`a ${word} member with a warning keeps its mark and label beside its actions at ${viewport.width}`, async ({ mount, page }) => {
      await page.setViewportSize(viewport);
      await mount(story);
      const member = memberNamed(page, name);
      const mark = member.locator("[data-queue-member-word] svg");
      await expectMarkAtRest(page, member, word);
      const resting = await boxes(page);
      await nameButton(member, name).focus();
      await page.keyboard.press("Tab");
      const first = member.getByRole("button", { name: actions[0] });
      await expect(first).toBeFocused();
      await expect.poll(() => shownButtons(page)).toEqual(actions);
      await expect(mark).toBeVisible();
      await expect(nameButton(member, name), "a screen reader still hears the status").toBeVisible();
      await first.blur();
      await expectMarkAtRest(page, member, word);
      await mark.hover();
      await expect.poll(() => shownButtons(page)).toEqual(actions);
      await expect(member.locator("[data-queue-member-word]")).toBeHidden();
      await expect(page.locator(".ds-tooltip", { hasText: "Checklist not read" })).toBeVisible();
      await expect(mark).toBeVisible();
      expect(await boxes(page)).toEqual(resting);
    });
  }

  for (const { warning, name } of UNCLEAR_SAVES) {
    test(`a cancelled member with an unclear save and ${warning} keeps its mark beside Rerun at ${viewport.width}`, async ({ mount, page }) => {
      await page.setViewportSize(viewport);
      await mount(CANCELLED);
      await expect(page.locator("[data-queue-line]")).toContainText("Save unclear");
      const member = memberNamed(page, name);
      const mark = member.locator("[data-queue-member-word] svg");
      await expectMarkAtRest(page, member, "Unclear save");
      const resting = await boxes(page);
      await member.hover();
      await expect.poll(() => shownButtons(page)).toEqual(["Rerun"]);
      await expect(member.locator("[data-queue-member-word]")).toBeHidden();
      await expect(mark).toBeVisible();
      await page.mouse.move(0, 0);
      await expectMarkAtRest(page, member, "Unclear save");
      await nameButton(member, name).focus();
      await page.keyboard.press("Tab");
      await expect(member.getByRole("button", { name: "Rerun" })).toBeFocused();
      await expect.poll(() => shownButtons(page)).toEqual(["Rerun"]);
      await expect(mark).toBeVisible();
      expect(await boxes(page)).toEqual(resting);
    });
  }

  test(`row buttons take the place of the time and move nothing at ${viewport.width}`, async ({ mount, page }) => {
    await page.setViewportSize(viewport);
    await mount(STORY);
    const row = (title: string) => rowOf(page, title);
    await expect(row(RUNNING)).toBeVisible();
    const resting = await boxes(page);
    expect(await shownButtons(page)).toEqual([]);
    expect(await markColumns(page), "the state marks of a group start in one column").toEqual([1]);

    await row(RUNNING).hover();
    expect(await shownButtons(page)).toEqual(["Pause", "Cancel run"]);
    await expect(row(RUNNING).locator("[data-queue-time]")).toBeHidden();
    expect(await boxes(page)).toEqual(resting);
    const [, buttonsStart] = await edges(row(RUNNING).locator("[data-queue-row-actions]"));
    const [nameEnd] = await edges(row(RUNNING).locator("[data-demo-row-title]"));
    const [linkEnd] = await edges(row(RUNNING).locator("[data-demo-row-link]"));
    expect(nameEnd, "a long name ends before the buttons").toBeLessThanOrEqual(buttonsStart);
    expect(linkEnd, "the link beside the name ends before the buttons").toBeLessThanOrEqual(buttonsStart);
    expect(await shownFacts(row(RUNNING)), "a fact that does not fit whole is left out").toEqual({ text: "EID 10000002 · HR status: Leave with pay", indent: 0 });
    expect(await shownFacts(row("Gray Novak")), "the next fact takes the place of a first one that is too long").toEqual({ text: "EID 10000003 · HR status: Active", indent: 0 });
    expect(await factsLineHeight(row("Blake Moreno")), "no empty line when no fact fits").toBeLessThan(1);
    await saveStateFrame(page, STORY, viewport.width);

    await row("Gray Novak").hover();
    expect(await shownButtons(page)).toEqual(["Rerun", "Delete run"]);
    await row("Blake Moreno").hover();
    expect(await shownButtons(page)).toEqual([]);
    await expect(row("Blake Moreno").locator("[data-queue-time]")).toBeVisible();
    const person = page.locator("[data-queue-members] tr", { hasText: "Okafor, Chinedu" });
    await person.hover();
    expect(await shownButtons(page)).toEqual(["Cancel run"]);
    await expect(person.locator("[data-queue-member-word] svg"), "the state mark stays beside the buttons").toBeVisible();
    const [markEnd] = await edges(person.locator("[data-queue-member-word] svg"));
    const [, pressStart] = await edges(person.locator("[data-queue-row-actions]"));
    expect(markEnd).toBeLessThanOrEqual(pressStart);
    expect(await boxes(page)).toEqual(resting);

    await page.mouse.move(0, 0);
    await expect.poll(() => shownButtons(page)).toEqual([]);
    await reachButtonsByKeyboard(page, row(RUNNING), resting);
  });
}

test.describe("on a touch screen", () => {
  test.use({ hasTouch: true, isMobile: true });

  test("a selected completed member shows only its two actions", async ({ mount, page }) => {
    await mount(COMPLETED);
    await expectOnlyActions(page, memberNamed(page, COMPLETED_NAME), { name: COMPLETED_NAME, actions: ENDED_ACTIONS });
  });

  test("a selected cancelled batch member shows only its two actions", async ({ mount, page }) => {
    await mount(CANCELLED);
    await expectOnlyActions(page, memberNamed(page, CANCELLED_NAME), { name: CANCELLED_NAME, actions: ENDED_ACTIONS });
  });

  test("the first tap reaches the row, and only the selected row shows its buttons", async ({ mount, page }) => {
    await mount(STORY);
    await expect(rowOf(page, RUNNING)).toBeVisible();
    await recordTaps(page);
    const time = await rowOf(page, RUNNING).locator("[data-queue-time]").boundingBox();
    expect(time).not.toBeNull();
    await page.touchscreen.tap((time?.x ?? 0) + (time?.width ?? 0) / 2, (time?.y ?? 0) + (time?.height ?? 0) / 2);
    await expect(page.locator("body")).toHaveAttribute("data-tapped", "row");
    expect(await shownButtons(page)).toEqual([]);
    await mount("queue/row/assistant-started-live");
    await expect.poll(() => shownButtons(page)).toEqual(["Cancel run"]);
  });

  test("a second tap within 300 ms after the buttons appear presses none of them", async ({ mount, page }) => {
    await mount(STORY);
    await expect(rowOf(page, RUNNING)).toBeVisible();
    const seen = await rowOf(page, RUNNING).evaluate(selectAndReach);
    expect(seen).toEqual({ resting: false, atOnce: { shown: "1", reached: false }, delays: [300], later: true });
  });
});
