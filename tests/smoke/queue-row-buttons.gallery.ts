import type { Locator, Page } from "@playwright/test";
import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, saveStateFrame, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

const STORY = "queue/row/buttons";
const CANCELLED = "queue/interaction/cancelled-member";
const COMPLETED = "queue/interaction/completed-member";
const COMPLETED_NAME = "Synthetic Sam, Person Lookup, done";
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

const cancelledMember = (page: Page) => page.getByRole("table", { name: "Members of Person Lookup" })
  .getByRole("row").filter({ has: page.getByRole("button", { name: "Synthetic Alex, Person Lookup, cancelled", exact: true }) });

async function expectMemberActions(page: Page) {
  const member = cancelledMember(page);
  expect(await shownButtons(page)).toEqual(["Rerun", "Delete run"]);
  await expect(member.locator("[data-queue-member-word]")).toBeHidden();
  await expect(member.locator("[data-queue-member-word] svg")).toHaveCSS("visibility", "hidden");
}

const ENDED_ACTIONS = ["Rerun", "Delete run"];
const DONE_MEMBERS = [
  { group: "batch", story: COMPLETED, name: COMPLETED_NAME },
  { group: "run group", story: STORY, name: "Alvarez, Maria, Person Lookup, done" },
];
const KEPT_MARKS = [
  { name: "Synthetic Casey, Person Lookup, done", word: "Done", actions: [] },
  { name: "Synthetic Penny, Person Lookup, unclear save", word: "Unclear save", actions: ENDED_ACTIONS },
  { name: "Synthetic Ivy, Person Lookup, failed", word: "Failed", actions: ENDED_ACTIONS },
  { name: "Synthetic Max, Person Lookup, done with warnings", word: "Done", actions: ENDED_ACTIONS },
];
const memberNamed = (page: Page, name: string) => page.getByRole("row").filter({ has: page.getByRole("button", { name, exact: true }) });

async function expectDoneAtRest(page: Page, member: Locator) {
  const word = member.locator("[data-queue-member-word]");
  await expect(word).toHaveText("Done");
  await expect(word).toBeVisible();
  await expect(word.locator("svg")).toBeVisible();
  expect(await shownButtons(page)).toEqual([]);
}

async function expectDoneActions(page: Page, member: Locator, name: string) {
  expect(await shownButtons(page)).toEqual(ENDED_ACTIONS);
  await expect(member.locator("[data-queue-member-word]")).toBeHidden();
  await expect(member.locator("[data-queue-member-word] svg")).toHaveCSS("visibility", "hidden");
  await expect(member.locator("[data-queue-member-open]"), "a screen reader still hears the status").toHaveAccessibleName(name);
}

for (const viewport of DESKTOP_VIEWPORTS) {
  for (const { group, story, name } of DONE_MEMBERS) {
    test(`a completed ${group} member yields its Done mark to actions at ${viewport.width}`, async ({ mount, page }) => {
      await page.setViewportSize(viewport);
      await mount(story);
      const member = memberNamed(page, name);
      await expectDoneAtRest(page, member);
      const resting = await boxes(page);
      await member.hover();
      await expectDoneActions(page, member, name);
      expect(await boxes(page)).toEqual(resting);
      await page.mouse.move(0, 0);
      await expectDoneAtRest(page, member);
      await member.locator("[data-queue-member-open]").focus();
      await page.keyboard.press("Tab");
      const rerun = member.getByRole("button", { name: "Rerun" });
      await expect(rerun).toBeFocused();
      await expectDoneActions(page, member, name);
      expect(await boxes(page)).toEqual(resting);
      await rerun.blur();
      await expectDoneAtRest(page, member);
    });
  }

  test(`members without actions and members that did not succeed keep their mark at ${viewport.width}`, async ({ mount, page }) => {
    await page.setViewportSize(viewport);
    await mount(COMPLETED);
    for (const { name, word, actions } of KEPT_MARKS) {
      const status = memberNamed(page, name).locator("[data-queue-member-word]");
      await expect(status).toHaveText(word);
      await memberNamed(page, name).hover();
      expect(await shownButtons(page)).toEqual(actions);
      await expect(status.locator("svg")).toBeVisible();
    }
  });

  test(`a cancelled batch member yields its mark and word to actions at ${viewport.width}`, async ({ mount, page }) => {
    await page.setViewportSize(viewport);
    await mount(CANCELLED);
    const member = cancelledMember(page);
    const word = member.locator("[data-queue-member-word]");
    const restored = async () => {
      await expect(word).toHaveText("Cancelled");
      await expect(word).toBeVisible();
      await expect(word.locator("svg")).toBeVisible();
      expect(await shownButtons(page)).toEqual([]);
    };
    await restored();
    const resting = await boxes(page);
    const passive = page.getByRole("row").filter({ has: page.getByRole("button", { name: "Synthetic Sam, Person Lookup, cancelled", exact: true }) });
    const status = passive.locator("[data-queue-member-word]");
    await expect(status).toHaveText("Cancelled");
    await expect(status).toBeVisible();
    await passive.hover();
    await expect(status).toBeVisible();
    await expect(status.locator("svg")).toBeVisible();
    await expect(passive.locator("[data-queue-row-actions]")).toHaveCount(0);
    expect(await shownButtons(page)).toEqual([]);
    expect(await boxes(page)).toEqual(resting);
    await member.hover();
    await expectMemberActions(page);
    expect(await boxes(page)).toEqual(resting);
    await page.mouse.move(0, 0);
    await restored();
    await member.locator("[data-queue-member-open]").focus();
    await page.keyboard.press("Tab");
    const rerun = member.getByRole("button", { name: "Rerun" });
    await expect(rerun).toBeFocused();
    await expectMemberActions(page);
    expect(await boxes(page)).toEqual(resting);
    await rerun.blur();
    await restored();
    expect(await boxes(page)).toEqual(resting);
  });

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
    await saveStateFrame(page, `${STORY}/hover`, viewport.width);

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

  test("a selected cancelled member shows only its two actions", async ({ mount, page }) => {
    await mount(CANCELLED);
    await expect(cancelledMember(page)).toBeVisible();
    await expectMemberActions(page);
  });

  test("a selected completed member shows only its two actions", async ({ mount, page }) => {
    await mount(COMPLETED);
    const member = memberNamed(page, COMPLETED_NAME);
    await expect(member).toBeVisible();
    await expectDoneActions(page, member, COMPLETED_NAME);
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
