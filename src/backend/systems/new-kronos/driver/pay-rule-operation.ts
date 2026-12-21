import type { ElementHandle, Frame, Locator } from "playwright";
import type { z } from "zod";
import { payRuleKey } from "../../../../models/systems/new-kronos/match-pay-rule.js";
import type { MutationCapability } from "../../../../models/ui/driver.js";
import {
  PayRuleTargetSchema, ReviewedPayRuleSchema, type ReviewedPayRule, PEOPLE_DISPLAYED_EID, type PayRuleDriverSchema, type PayRuleTarget,
} from "../../../../models/ui/new-kronos-pay-rule.js";
import { payRuleVerdict } from "../../../../rules/kronos/pay-rule-verdict.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { assertMintedMutationCapability } from "../../../../workflow-kit/mutation-capability.js";
import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import { clickWithMutationCapability } from "../../browser-shared/mutation-click.js";
import { CONTROL_TIMEOUT_MS, NewKronosDriverError, pollUntil, type KronosVisit } from "./driver-controls.js";
import { gridDate, observePeopleGrid, peopleEmployee, readGridRows, readPeopleGrid } from "./pay-rule-grid.js";
import { payRuleUi as ui } from "./pay-rule-ui-registry.js";
import { assertPerson, openPayRules, peopleClick, peopleFrame } from "./people-visit.js";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function monthIndex(title: string) {
  const parts = /^([A-Za-z]+) (\d{4})$/u.exec(title);
  const month = MONTHS.indexOf(parts?.[1] ?? "");
  if (month < 0 || !parts?.[2]) throw new NewKronosDriverError("Unrecognized pay rule calendar title");
  return Number(parts[2]) * 12 + month;
}

async function setCalendarMonth(visit: KronosVisit, root: Frame, target: PayRuleTarget) {
  const calendar = ui.calendar(root);
  const heading = calendar.locator(".jqx-calendar-title-content");
  const month = Number(target.effectiveDate.slice(0, 4)) * 12 + Number(target.effectiveDate.slice(5, 7)) - 1;
  visit.assertCurrent();
  let shown = monthIndex((await heading.innerText({ timeout: CONTROL_TIMEOUT_MS })).trim());
  for (let attempt = 0; shown !== month && attempt < 36; attempt++) {
    const delta = shown > month ? -1 : 1;
    const arrow = calendar.locator(delta < 0 ? ".jqx-icon-arrow-left" : ".jqx-icon-arrow-right");
    await peopleClick(visit, arrow, "new-kronos.people.calendar-month");
    const moved = await pollUntil(visit.clock, 5000, async () => {
      visit.assertCurrent();
      const next = monthIndex((await heading.innerText({ timeout: CONTROL_TIMEOUT_MS })).trim());
      return next === shown + delta ? next : null;
    });
    if (moved.value === null) throw new NewKronosDriverError("Pay rule calendar did not advance one month");
    shown = moved.value;
  }
  if (shown !== month) throw new NewKronosDriverError("The pay rule month is out of range");
}

async function setEffectiveDate(visit: KronosVisit, root: Frame, target: PayRuleTarget, index: number) {
  const cell = ui.editorCells(root, index).nth(3);
  await peopleClick(visit, cell, "new-kronos.people.effective-date");
  await peopleClick(visit, ui.calendarButton(root), "new-kronos.people.calendar");
  await setCalendarMonth(visit, root, target);
  const day = String(Number(target.effectiveDate.slice(-2)));
  const date = ui.calendar(root).locator(".jqx-calendar-cell-month:not(.jqx-calendar-cell-othermonth)").filter({ hasText: new RegExp(`^\\s*${day}\\s*$`, "u") });
  await peopleClick(visit, date, "new-kronos.people.calendar-day");
  visit.assertCurrent();
  await ui.dateInput(root).press("Enter", { timeout: CONTROL_TIMEOUT_MS });
  visit.assertCurrent();
  recordBrowserAction("pressed", "new-kronos.people.confirm-date");
  const committed = await pollUntil(visit.clock, 5000, async () => {
    visit.assertCurrent();
    const text = (await cell.innerText({ timeout: CONTROL_TIMEOUT_MS })).trim();
    return text && gridDate(text) === target.effectiveDate ? true : null;
  });
  if (!committed.value) throw new NewKronosDriverError("The effective date did not reach the pay rule grid");
}

async function confirmRule(visit: KronosVisit, root: Frame, target: PayRuleTarget, code: Locator) {
  await peopleClick(visit, ui.result(root, target.newPayRule), "new-kronos.people.select-rule");
  const confirm = ui.confirm(root);
  visit.assertCurrent();
  await confirm.evaluate(element => {
    if (!(element instanceof HTMLElement) || element.matches(":disabled") || element.closest('[aria-disabled="true"]')) {
      throw new Error("The pay rule lookup OK control cannot be activated");
    }
    element.click();
  }, undefined, { timeout: CONTROL_TIMEOUT_MS });
  visit.assertCurrent();
  recordBrowserAction("clicked", "new-kronos.people.confirm-rule");
  const readbackMs = 5000;
  const deadline = visit.clock.monotonicMs() + readbackMs;
  const selected = await pollUntil(visit.clock, readbackMs, async () => {
    visit.assertCurrent();
    const remaining = Math.ceil(deadline - visit.clock.monotonicMs());
    if (remaining <= 0) return null;
    const value = await code.innerText({ timeout: remaining });
    visit.assertCurrent();
    return visit.clock.monotonicMs() < deadline && value.trim() === target.newPayRule ? true : null;
  });
  if (!selected.value) throw new NewKronosDriverError("The selected code did not reach the pay rule grid");
  visit.assertCurrent();
  await confirm.waitFor({ state: "hidden", timeout: CONTROL_TIMEOUT_MS });
}

async function chooseRule(visit: KronosVisit, root: Frame, target: PayRuleTarget, index: number) {
  visit.assertCurrent();
  const cells = ui.editorCells(root, index);
  if (!await cells.nth(2).isVisible() && await ui.add(root, index).isVisible()) {
    await peopleClick(visit, ui.add(root, index), "new-kronos.people.add-row");
    await cells.nth(2).waitFor({ state: "visible", timeout: CONTROL_TIMEOUT_MS });
    await assertPerson(visit, root, target);
  }
  const values = await cells.allTextContents();
  if (values.length !== 4 || values[2]?.trim() !== "" || values[3]?.trim() !== "") {
    throw new NewKronosDriverError("The expected empty pay rule row is unavailable");
  }
  const code = cells.nth(2);
  await peopleClick(visit, code, "new-kronos.people.pay-rule");
  visit.assertCurrent();
  await ui.lookup(root).dispatchEvent("click", undefined, { timeout: CONTROL_TIMEOUT_MS });
  visit.assertCurrent();
  recordBrowserAction("clicked", "new-kronos.people.lookup");
  visit.assertCurrent();
  await ui.search(root).fill(target.newPayRule, { timeout: CONTROL_TIMEOUT_MS });
  visit.assertCurrent();
  recordBrowserAction("typed", "new-kronos.people.search-rule");
  await confirmRule(visit, root, target, code);
}

type StagedRule = { root: Frame; values: ReviewedPayRule; history: ReturnType<typeof readGridRows> };

function matchesStagedRows(staged: StagedRule, rows: ReturnType<typeof readGridRows>) {
  const { values, history } = staged;
  const expected = [...history, { code: values.newPayRule, effectiveDate: values.effectiveDate }];
  const sorted = (entries: typeof rows) => entries.toSorted((a, b) => a.effectiveDate.localeCompare(b.effectiveDate));
  return canonicalJsonStringify(sorted(rows)) === canonicalJsonStringify(sorted(expected));
}

async function stagedValues(visit: KronosVisit, staged: StagedRule, rows: ReturnType<typeof readGridRows>) {
  const { root, values: target } = staged;
  if (!matchesStagedRows(staged, rows)) {
    throw new NewKronosDriverError("The current and proposed pay rules disagree with the staged election");
  }
  visit.assertCurrent();
  if (!await ui.save(root).isEnabled({ timeout: CONTROL_TIMEOUT_MS })) throw new NewKronosDriverError("No staged pay rule is ready to save");
  const emplId = await peopleEmployee(visit, root);
  await assertPerson(visit, root, target);
  return ReviewedPayRuleSchema.parse({ ...target, emplId });
}

async function stage(visit: KronosVisit, target: ReviewedPayRule) {
  const { root, read } = await openPayRules(visit, target);
  if (payRuleVerdict(target, read).state !== "absent") {
    throw new NewKronosDriverError("The current rule changed before staging");
  }
  await assertPerson(visit, root, target);
  await chooseRule(visit, root, target, read.rows.length);
  await assertPerson(visit, root, target);
  await setEffectiveDate(visit, root, target, read.rows.length);
  const staged = { root, values: target, history: read.rows };
  const values = await stagedValues(visit, staged, await readPeopleGrid(visit, root));
  return { ...staged, values };
}

function guardSaveEmployee(button: Element, emplId: string) {
  const controller = new AbortController();
  window.addEventListener("click", event => {
    if (!event.composedPath().includes(button)) return;
    let allow = false;
    try {
      const people = Array.from(document.querySelectorAll(".empName")).filter(person => {
        const { width, height } = person.getBoundingClientRect();
        return width > 0 && height > 0 && person.checkVisibility({ visibilityProperty: true });
      });
      const ids = new Set(people.flatMap(person =>
        `${person.getAttribute("title") ?? ""} ${person.textContent ?? ""}`.match(/(?<!\d)\d{8}(?!\d)/gu) ?? []));
      allow = people.length === 1 && ids.size === 1 && ids.has(emplId);
    } finally {
      if (!allow) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }
  }, { capture: true, signal: controller.signal });
  return { stop() { controller.abort(); } };
}

async function clickForEmployee(
  visit: KronosVisit, button: ElementHandle<HTMLElement | SVGElement>, emplId: string, capability: MutationCapability,
) {
  const identity = await button.evaluateHandle(guardSaveEmployee, emplId);
  try {
    visit.assertCurrent();
    await clickWithMutationCapability(capability, button, CONTROL_TIMEOUT_MS);
  } finally {
    try {
      await identity.evaluate(guard => guard.stop());
    } finally {
      await identity.dispose();
    }
  }
}

async function clickSave(visit: KronosVisit, staged: StagedRule, capability: MutationCapability) {
  visit.assertCurrent();
  const button = await ui.save(staged.root).elementHandle({ timeout: CONTROL_TIMEOUT_MS });
  try {
    visit.assertCurrent();
    const observation = await ui.grid(staged.root).evaluateHandle(observePeopleGrid, button, { timeout: CONTROL_TIMEOUT_MS });
    try {
      const rows = readGridRows(await observation.evaluate(state => state.grid));
      await stagedValues(visit, staged, rows);
      await observation.evaluate(({ guard }) => {
        if (!guard) throw new Error("Missing People grid guard");
        guard.armed = true;
      });
      await clickForEmployee(visit, button, staged.values.emplId, capability);
    } finally {
      try {
        await observation.evaluate(({ guard }) => guard?.stop());
      } finally {
        await observation.dispose();
      }
    }
  } finally {
    await button.dispose();
  }
}

export function payRuleOperations(visit: KronosVisit): z.output<typeof PayRuleDriverSchema> {
  let staged: StagedRule | undefined;
  let attempted: StagedRule | undefined;
  return {
    async read(id) {
      if (id !== PEOPLE_DISPLAYED_EID) throw new NewKronosDriverError("Unknown People observation");
      return peopleEmployee(visit, peopleFrame(visit));
    },
    async readPayRules(input) {
      staged = undefined;
      const target = "historyDigest" in input ? ReviewedPayRuleSchema.parse(input) : PayRuleTargetSchema.parse(input);
      const { read } = await openPayRules(visit, target);
      if (attempted && payRuleKey(attempted.values) === payRuleKey(target)
        && !matchesStagedRows(attempted, read.rows)) {
        throw new NewKronosDriverError("The saved pay rule or its original history changed after staging");
      }
      return read;
    },
    async stagePayRule(input) {
      staged = undefined;
      staged = await stage(visit, ReviewedPayRuleSchema.parse(input));
      return staged.values;
    },
    async savePayRule(input, capability) {
      assertMintedMutationCapability(capability);
      const current = staged;
      staged = undefined;
      if (!current || canonicalJsonStringify(input) !== canonicalJsonStringify(current.values)) {
        throw new NewKronosDriverError("The requested pay rule is not staged on this visit");
      }
      const { root, values } = current;
      attempted = current;
      await clickSave(visit, current, capability);
      const save = ui.save(root);
      visit.assertCurrent();
      recordBrowserAction("clicked", "new-kronos.people.save");
      const settled = await pollUntil(visit.clock, 20_000, async () => {
        visit.assertCurrent();
        return await save.getAttribute("disabled", { timeout: CONTROL_TIMEOUT_MS }) !== null ? true : null;
      });
      if (!settled.value) throw new NewKronosDriverError("People did not acknowledge Save");
      await assertPerson(visit, root, values);
    },
  };
}
