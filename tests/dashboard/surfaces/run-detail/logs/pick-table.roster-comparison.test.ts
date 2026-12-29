// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, it } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { LogDecisionBlock, type DecisionAnswerHandler } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision.js";
import type { LogDecisionAnswer } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision-model.js";
import { workbookReferenceLogDecision } from "../../../../../src/dashboard/surfaces/run-detail/logs/workbook-write-model.js";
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
const lines = (table: string) => [...document.querySelectorAll("table")].filter(node => node.getAttribute("aria-label") === table).flatMap(node => [...node.querySelectorAll("tbody tr")])
  .map(row => [...row.querySelectorAll("th, td")].map(cell => cell.textContent));
const compared = () => lines("Roster rows compared");
const narrowLabels = () => [...document.querySelectorAll('table[aria-label="Roster rows compared"] tbody tr')]
  .map(row => [...row.querySelectorAll("td")].map(cell => cell.getAttribute("data-label")));
const columnHeaders = () => [...document.querySelectorAll('table[aria-label="Roster rows compared"] thead th')].map(cell => cell.textContent);

describe("two saved roster rows that disagree about one person", () => {
  it("sets the sources side by side with only the values that differ and picks neither", async () => {
    const answers: LogDecisionAnswer[] = [];
    await draw(onboardingRosterChoice().choice, (_option, answer) => { answers.push(answer); });
    assert.deepEqual(compared(), [
      ["Row", ROSTER_A.label, ROSTER_B.label],
      ["Legal name", "Sample hire, first spelling (differs)", "Sample hire, second spelling (differs)"],
      ["Full row", "Show", "Show"],
    ]);
    assert.deepEqual(checked(), []);
    assert.equal(button("Confirm").disabled, true);
    await click(ROSTER_B.label);
    assert.deepEqual(checked(), [ROSTER_B.label]);
    assert.deepEqual(answers, [], "choosing a row sends nothing");
    await click("Confirm");
    assert.deepEqual(answers, [{ candidate: `${ROSTER_B.digest}/people/person` }]);
  });

  it("names each narrow value by row number and keeps the full name on every choice, column and opened row", async () => {
    await draw(onboardingRosterChoice().choice, accept);
    assert.deepEqual(narrowLabels(), [[null, null], ["Row 12", "Row 8"], ["Row 12", "Row 8"]]);
    assert.deepEqual(radios().map(radio => [radio.getAttribute("aria-label"), radio.textContent]),
      [[ROSTER_A.label, ROSTER_A.label], [ROSTER_B.label, ROSTER_B.label], ["Enter row number", "Enter row number"]]);
    assert.deepEqual(columnHeaders(), ["Field", ROSTER_A.label, ROSTER_B.label]);
    await click(`Show ${ROSTER_B.label}`);
    assert.equal(lines(ROSTER_B.label).length, 5);
    assert.equal(button(`Hide ${ROSTER_B.label}`).textContent, "Hide");
    assert.equal(button(`Show ${ROSTER_A.label}`).textContent, "Show");
  });

  it.each([
    ["the rows share a number", { ...ROSTER_B, rowNumber: 12, label: '"Roster B" · People · Row 12' }],
    ["a row has no number", { ...ROSTER_B, rowNumber: undefined, label: '"Roster B" · People' }],
  ])("keeps the full name beside each narrow value when %s", async (_case, second) => {
    await draw(onboardingRosterChoice([ROSTER_A, second]).choice, accept);
    const full = [ROSTER_A.label, second.label];
    assert.deepEqual(narrowLabels(), [[null, null], full, full]);
  });

  it("opens each captured row in place and keeps the pick", async () => {
    await draw(onboardingRosterChoice([{ ...ROSTER_A, eid: "10800001" }, ROSTER_B]).choice, accept);
    await click(ROSTER_B.label);
    await click(`Show ${ROSTER_A.label}`);
    assert.deepEqual(lines(ROSTER_A.label), [
      ["Email", "sample.hire@example.test"], ["Legal name", "Sample hire, first spelling"], ["Lived name", "Sample lived name"],
      ["Employee ID", "Filled"], ["Transaction Number", "—No value"],
    ]);
    const toggle = button(`Hide ${ROSTER_A.label}`);
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    assert.match(document.getElementById(toggle.getAttribute("aria-controls") ?? "")?.textContent ?? "", /"Roster A" · People · Row 12/u);
    await click(`Show ${ROSTER_B.label}`);
    assert.deepEqual(lines(ROSTER_A.label), [], "one captured row is open at a time");
    assert.equal(lines(ROSTER_B.label).length, 5);
    await click(`Hide ${ROSTER_B.label}`);
    assert.deepEqual(lines(ROSTER_B.label), []);
    assert.deepEqual(checked(), [ROSTER_B.label]);
    assert.doesNotMatch(document.body.textContent ?? "", /10800001/u);
    assert.doesNotMatch(document.body.innerHTML, new RegExp(ROSTER_A.digest, "u"));
  });

  it.each([["ArrowRight", 0, 1], ["ArrowDown", 1, 2], ["ArrowLeft", 0, 2], ["ArrowRight", 2, 0]] as const)(
    "moves between compared rows with %s from option %i to option %i",
    async (key, start, end) => {
    await draw(onboardingRosterChoice().choice, accept);
    assert.deepEqual(compared()[0], ["Row", ROSTER_A.label, ROSTER_B.label]);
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
    await click(`Show ${ROSTER_A.label}`);
    assert.equal(lines(ROSTER_A.label).length, 5);
  });

  it("drops the pick when a source moves on although its values read the same", async () => {
    const { choice, resolution } = onboardingRosterChoice();
    await draw(choice, accept);
    await click(ROSTER_B.label);
    await draw(choice, accept);
    assert.deepEqual(checked(), [ROSTER_B.label], "an unchanged reread keeps the pick");
    const [first, second] = resolution.candidates;
    await draw({ ...choice, resolution: { ...resolution, candidates: [first, { ...second, workbookVersion: 8 }] } }, accept);
    assert.deepEqual(checked(), []);
    assert.equal(button("Confirm").disabled, true);
  });

  it("compares every candidate and takes no typed row number when two sources share one", async () => {
    await draw(onboardingRosterChoice([ROSTER_A, { ...ROSTER_B, rowNumber: 12, label: '"Roster B" · People · Row 12' }, { ...ROSTER_B, rowId: "other" }]).choice, accept);
    assert.deepEqual(radios().map(radio => radio.getAttribute("aria-label")), [ROSTER_A.label, '"Roster B" · People · Row 12', ROSTER_B.label]);
    assert.deepEqual(compared()[0], ["Row", ROSTER_A.label, '"Roster B" · People · Row 12', ROSTER_B.label]);
    assert.ok(document.querySelector("input") === null);
  });
});

it("compares Onboarding's rows only and leaves another type's rows in the pick table", async () => {
  await draw(onboardingRosterChoice().choice, accept);
  assert.equal(compared().length, 3);
  await draw(workbookReferenceChoice().choice, accept);
  assert.deepEqual(compared(), []);
  assert.equal(lines("Roster rows").length, 2);
});
