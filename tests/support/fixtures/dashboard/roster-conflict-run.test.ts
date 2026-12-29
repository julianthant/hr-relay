// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, it } from "vitest";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { LogDecisionBlock } from "../../../../src/dashboard/surfaces/run-detail/logs/log-decision.js";
import type { LogDecisionAnswer } from "../../../../src/dashboard/surfaces/run-detail/logs/log-decision-model.js";
import { ROSTER_CONFLICT_RUN } from "./roster-conflict-run.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const ROW_A = '"Onboarding_hires_academic_personnel_2026" · Hires · Row 12';
const ROW_B = '"Roster B" · Hires · Row 8';
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

async function drawDecision() {
  const answers: LogDecisionAnswer[] = [];
  const [entry] = ROSTER_CONFLICT_RUN.steps.flatMap(step => step.entries);
  assert.ok(entry?.kind === "decision");
  const block = createElement(LogDecisionBlock, { decision: entry.decision, onAnswer: (_option, answer) => { answers.push(answer); } });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root?.render(createElement(TooltipProvider, null, block)));
  return answers;
}
const radios = () => [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
const click = async (name: string) => {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find(node => (node.getAttribute("aria-label") ?? node.textContent) === name);
  assert.ok(found, name);
  await act(async () => { found.click(); });
};
const described = (radio: Element) => document.getElementById(radio.getAttribute("aria-describedby") ?? "")?.textContent;
const details = (label: string) => [...document.querySelectorAll('[role="group"]')].filter(node => node.getAttribute("aria-label") === label)
  .flatMap(node => [...node.querySelectorAll("dt")]).map(term => [term.textContent, term.nextElementSibling?.textContent]);

describe("the gallery run that waits on two roster rows", () => {
  it("waits in the first Onboarding stage and has run nothing after it", () => {
    assert.equal(ROSTER_CONFLICT_RUN.name, "casey.hire@example.test");
    assert.deepEqual(ROSTER_CONFLICT_RUN.timeline.map(({ label, state }) => [label, state]), [
      ["Read and validate hire data", "waiting"],
      ["Check UCPath duplicates", "pending"],
      ["Search I-9 profiles", "pending"],
      ["Review UCPath hire findings", "pending"],
      ["Create or reuse the I-9 record", "pending"],
      ["File and verify the UCPath hire", "pending"],
      ["Fill verified master results", "pending"],
    ]);
    assert.deepEqual(ROSTER_CONFLICT_RUN.timeline[0]?.substeps.map(({ label, state }) => [label, state]), [
      ["Choose roster row", "waiting"], ["Read CRM hire data", "pending"], ["Validate hire data", "pending"],
    ]);
    assert.deepEqual(ROSTER_CONFLICT_RUN.steps.map(({ title }) => title), ["Read and validate hire data"]);
    assert.equal(ROSTER_CONFLICT_RUN.timeline[0]?.stepId, ROSTER_CONFLICT_RUN.steps[0]?.id);
  });

  it("compares the two saved rows, opens one in place and selects the other", async () => {
    const answers = await drawDecision();
    assert.deepEqual(radios().map(radio => [radio.getAttribute("aria-label"), described(radio)]), [
      [ROW_A, "Legal name Casey (differs)"], [ROW_B, "Legal name Kasey (differs)"], ["Enter row number", undefined],
    ]);
    assert.deepEqual(radios().map(radio => radio.getAttribute("aria-checked")).filter(value => value === "true"), []);
    await click(`Details for ${ROW_A}`);
    assert.deepEqual(details(ROW_A).slice(0, 3), [
      ["Email", "casey.hire@example.test"], ["Legal name", "Casey"], ["Lived name", "Cas"],
    ]);
    await click(ROW_B);
    assert.deepEqual(radios().filter(radio => radio.getAttribute("aria-checked") === "true").map(radio => radio.getAttribute("aria-label")), [ROW_B]);
    assert.deepEqual(answers, []);
  });
});
