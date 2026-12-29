// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, it } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { LogDecisionBlock, type DecisionAnswerHandler } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision.js";
import type { LogDecisionAnswer } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision-model.js";
import { workbookReferenceLogDecision } from "../../../../../src/dashboard/surfaces/run-detail/logs/workbook-write-model.js";
import { PositiveIntSchema } from "../../../../../src/rules/identity/ids.js";
import { ROSTER_A, ROSTER_B } from "../../../../support/fixtures/dashboard/roster-conflict-choice.js";
import { onboardingRosterChoice, workbookReferenceChoice } from "../../../../support/fixtures/workbook-reference-choice.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
type Choice = Parameters<typeof workbookReferenceLogDecision>[0];
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

async function draw(choice: Choice, onAnswer?: DecisionAnswerHandler) {
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  const block = createElement(LogDecisionBlock, { decision: workbookReferenceLogDecision(choice), onAnswer });
  await act(async () => root?.render(createElement(TooltipProvider, null, block)));
}
const accept = () => undefined;
const radios = () => [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
const checked = () => radios().filter(radio => radio.getAttribute("aria-checked") === "true").map(radio => radio.getAttribute("aria-label"));
const button = (name: string) => {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find(node => (node.getAttribute("aria-label") ?? node.textContent) === name);
  assert.ok(found, name);
  return found;
};
const click = (name: string) => act(async () => { button(name).click(); });
const texts = (nodes: Iterable<Element> = []) => [...nodes].map(node => node.textContent);
const comparedValues = (radio: Element) => texts(document.getElementById(radio.getAttribute("aria-describedby") ?? "")?.children);
const options = () => radios().map(radio => [radio.getAttribute("aria-label"), comparedValues(radio)]);
const detailsOf = (label: string) => [...document.querySelectorAll('[role="group"]')].find(node => node.getAttribute("aria-label") === label);
const details = (label: string) => [...detailsOf(label)?.querySelectorAll("dt") ?? []].map(term => texts([term, ...term.nextElementSibling ? [term.nextElementSibling] : []]));
const tableRows = (table: string) => document.querySelectorAll(`table[aria-label="${table}"] tbody tr`).length;
const type = (text: string) => act(async () => {
  const input = document.querySelector("input");
  assert.ok(input);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const TYPED = ["Enter row number", []];
const optionA = [ROSTER_A.label, ["Legal name Sample hire, first spelling (differs)"]];
const optionB = [ROSTER_B.label, ["Legal name Sample hire, second spelling (differs)"]];

describe("two saved roster rows that disagree about one person", () => {
  it("lists each saved row once with the values that differ and picks neither", async () => {
    const answers: LogDecisionAnswer[] = [];
    await draw(onboardingRosterChoice().choice, (_option, answer) => { answers.push(answer); });
    assert.deepEqual(options(), [optionA, optionB, TYPED]);
    assert.equal(document.querySelectorAll("table").length, 0, "the choices are a list, not a table");
    assert.deepEqual(checked(), []);
    assert.equal(button("Confirm").disabled, true);
    await click(ROSTER_B.label);
    assert.deepEqual(checked(), [ROSTER_B.label]);
    assert.deepEqual(answers, [], "choosing a row sends nothing");
    await click("Confirm");
    assert.deepEqual(answers, [{ candidate: `${ROSTER_B.digest}/people/person` }]);
  });

  it("shows the full file, sheet and row on every choice and names its details after it", async () => {
    await draw(onboardingRosterChoice().choice, accept);
    for (const [index, { label }] of [ROSTER_A, ROSTER_B].entries()) {
      assert.equal(radios()[index].textContent?.split(label).length, 2, "the source stands once on its choice");
      assert.equal(button(`Details for ${label}`).textContent, "Details");
      assert.equal(button(`Details for ${label}`).getAttribute("aria-expanded"), "false");
    }
    assert.equal(radios()[2].textContent, "Enter row number");
  });

  it("keeps a name that matches unmarked and labels the other values that differ", async () => {
    const same = { ...ROSTER_B, legalName: ROSTER_A.legalName, livedName: undefined, eid: "10800001" };
    await draw(onboardingRosterChoice([ROSTER_A, same]).choice, accept);
    assert.deepEqual(options(), [
      [ROSTER_A.label, ["Legal name Sample hire, first spelling", "Lived name Sample lived name (differs)", "Employee ID —No value (differs)"]],
      [ROSTER_B.label, ["Legal name Sample hire, first spelling", "Lived name —No value (differs)", "Employee ID Filled (differs)"]],
      TYPED,
    ]);
    assert.doesNotMatch(document.body.textContent ?? "", /10800001/u);
  });

  it("opens each captured row under its own choice and keeps the pick", async () => {
    await draw(onboardingRosterChoice([{ ...ROSTER_A, eid: "10800001" }, ROSTER_B]).choice, accept);
    await click(ROSTER_B.label);
    await click(`Details for ${ROSTER_A.label}`);
    assert.deepEqual(details(ROSTER_A.label), [
      ["Email", "sample.hire@example.test"], ["Legal name", "Sample hire, first spelling"], ["Lived name", "Sample lived name"],
      ["Employee ID", "Filled"], ["Transaction Number", "—No value"],
    ]);
    const toggle = button(`Details for ${ROSTER_A.label}`);
    const opened = detailsOf(ROSTER_A.label);
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    assert.equal(opened?.id, toggle.getAttribute("aria-controls"));
    assert.ok(toggle.nextElementSibling === opened, "the details follow their own choice");
    assert.doesNotMatch(opened?.textContent ?? "", /Roster A/u, "the source is not repeated as a heading");
    await click(`Details for ${ROSTER_B.label}`);
    assert.deepEqual(details(ROSTER_A.label), [], "one captured row is open at a time");
    assert.equal(details(ROSTER_B.label).length, 5);
    await click(`Details for ${ROSTER_B.label}`);
    assert.deepEqual(details(ROSTER_B.label), []);
    assert.deepEqual(checked(), [ROSTER_B.label]);
    assert.doesNotMatch(document.body.textContent ?? "", /10800001/u);
    assert.doesNotMatch(document.body.innerHTML, new RegExp(ROSTER_A.digest, "u"));
  });

  it("takes a typed row number while a captured row is open and refuses one that is not a number", async () => {
    const answers: LogDecisionAnswer[] = [];
    const fourteenth = { ...ROSTER_B, label: '"Roster B" · People · Row 14', rowNumber: 14 };
    await draw(onboardingRosterChoice([ROSTER_A, fourteenth]).choice, (_option, answer) => { answers.push(answer); });
    await click(`Details for ${ROSTER_A.label}`);
    await type("x");
    assert.deepEqual(checked(), ["Enter row number"]);
    assert.equal(button("Confirm").disabled, true);
    await type("14");
    assert.equal(details(ROSTER_A.label).length, 5);
    await click("Confirm");
    assert.deepEqual(answers, [{ typed: "14" }]);
  });

  it.each([["ArrowRight", 0, 1], ["ArrowDown", 1, 2], ["ArrowLeft", 0, 2], ["ArrowRight", 2, 0]] as const)(
    "moves between compared rows with %s from option %i to option %i",
    async (key, start, end) => {
    await draw(onboardingRosterChoice().choice, accept);
    assert.deepEqual(options(), [optionA, optionB, TYPED]);
    assert.deepEqual(radios().map(radio => radio.tabIndex), [0, -1, -1]);
    radios()[start].focus();
    await act(async () => { radios()[start].dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
    assert.deepEqual(radios().map(radio => radio.getAttribute("aria-checked") === "true"), [0, 1, 2].map(index => index === end));
    assert.deepEqual(radios().map(radio => radio.tabIndex), [0, 1, 2].map(index => index === end ? 0 : -1));
    assert.ok(document.activeElement === radios()[end]);
  });

  it("locks the choice without an answer handler and still opens a captured row", async () => {
    await draw(onboardingRosterChoice().choice);
    assert.equal(radios().every(radio => radio.disabled), true);
    assert.equal(button("Confirm").disabled, true);
    await click(`Details for ${ROSTER_A.label}`);
    assert.equal(details(ROSTER_A.label).length, 5);
  });

  it("drops the pick when a source moves on although its values read the same", async () => {
    const { choice, resolution } = onboardingRosterChoice();
    await draw(choice, accept);
    await click(ROSTER_B.label);
    await draw(choice, accept);
    assert.deepEqual(checked(), [ROSTER_B.label], "an unchanged reread keeps the pick");
    const [first, second] = resolution.candidates;
    await draw({ ...choice, resolution: { ...resolution, candidates: [first, { ...second, workbookVersion: PositiveIntSchema.parse(8) }] } }, accept);
    assert.deepEqual(checked(), []);
    assert.equal(button("Confirm").disabled, true);
  });

  it("compares every candidate and takes no typed row number when two sources share one", async () => {
    await draw(onboardingRosterChoice([ROSTER_A, { ...ROSTER_B, rowNumber: 12, label: '"Roster B" · People · Row 12' }, { ...ROSTER_B, rowId: "other" }]).choice, accept);
    assert.deepEqual(options(), [optionA, ['"Roster B" · People · Row 12', optionB[1]], optionB]);
    assert.ok(document.querySelector("input") === null);
  });

  it("lists four saved rows the same way and sends the fourth", async () => {
    const answers: LogDecisionAnswer[] = [];
    const third = { ...ROSTER_B, digest: "c".repeat(64), label: '"Roster C" · People · Row 21', rowNumber: 21, legalName: "Sample hire, third spelling" };
    const fourth = { ...ROSTER_B, digest: "d".repeat(64), label: '"Roster D" · People · Row 3', rowNumber: 3, legalName: "Sample hire, fourth spelling" };
    await draw(onboardingRosterChoice([ROSTER_A, ROSTER_B, third, fourth]).choice, (_option, answer) => { answers.push(answer); });
    assert.deepEqual(options(), [
      optionA, optionB,
      [third.label, ["Legal name Sample hire, third spelling (differs)"]],
      [fourth.label, ["Legal name Sample hire, fourth spelling (differs)"]],
      TYPED,
    ]);
    assert.equal(document.querySelectorAll("table").length, 0);
    await click(fourth.label);
    await click("Confirm");
    assert.deepEqual(answers, [{ candidate: `${fourth.digest}/people/person` }]);
  });
});

it("lists Onboarding's rows only and leaves another type's rows in the pick table", async () => {
  await draw(onboardingRosterChoice().choice, accept);
  assert.deepEqual(options(), [optionA, optionB, TYPED]);
  assert.equal(document.querySelectorAll("table").length, 0);
  await draw(workbookReferenceChoice().choice, accept);
  assert.deepEqual(options(), [["July 6 · Row 2", []], ["August 2 · Row 3", []]]);
  assert.equal(document.querySelectorAll('[aria-label^="Details for"]').length, 0);
  assert.equal(tableRows("Roster rows"), 2);
});
