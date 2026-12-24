// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, it } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { LogDecisionBlock } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision.js";
import type { LogDecision } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision-model.js";
import { COMPARISONS, HIRE_REVIEW, HIRE_REVIEW_CONTEXT, LONG_PICK, RUN_DECISIONS } from "../../../../support/fixtures/dashboard/run-panel-story-fixtures.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

async function draw(decision: LogDecision) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(LogDecisionBlock, { decision, onAnswer: () => undefined }))));
  return host;
}

describe("the Request and UCPath table", () => {
  it("names its columns and rows and marks only the values that differ, with a sign and a hidden word", async () => {
    const host = await draw(COMPARISONS["long-values"]);
    const table = host.querySelector('table[aria-label="Request and UCPath values"]');
    assert.ok(table);
    assert.deepEqual([...table.querySelectorAll('thead th[scope="col"]')].map(cell => cell.textContent), ["Field", "Request", "UCPath"]);
    const rows = [...table.querySelectorAll("tbody tr")];
    assert.deepEqual(rows.map(row => row.querySelector('th[scope="row"]')?.textContent), ["Name", "Employee ID", "Department", "Preferred name"]);
    assert.deepEqual(rows.map(row => row.querySelectorAll("svg").length), [1, 0, 1, 1]);
    assert.deepEqual(rows.map(row => row.querySelector('[data-label="UCPath"] .sr-only')?.textContent), [" (differs)", undefined, " (differs)", " (differs)"]);
    assert.equal(rows[3].querySelector('[data-label="Request"]')?.textContent, "—No value");
  });
});

describe("the line above the buttons of a pick", () => {
  it.each([["pick-person", LONG_PICK], ["pick-row", RUN_DECISIONS["pick-row"]], ["workbook-row", RUN_DECISIONS["workbook-row"]]] as const)(
    "is absent for %s, whose form keeps the question as its name", async (_type, decision) => {
      const host = await draw(decision);
      const form = host.querySelector("form");
      assert.equal(form?.getAttribute("aria-label"), decision.title);
      assert.equal(form?.querySelectorAll("p").length, 0);
      assert.equal(form?.textContent?.includes(decision.served?.context ?? decision.title), false);
    });

  it("keeps the hire review's unconfirmed matches, which its table does not show", async () => {
    const host = await draw(HIRE_REVIEW);
    assert.deepEqual([...host.querySelectorAll("form p")].map(line => line.textContent), [HIRE_REVIEW_CONTEXT]);
  });
});
