// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, it, vi } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { DecisionCard } from "../../../../../src/dashboard/surfaces/run-detail/logs/decision-card.js";
import { LogDecisionBlock } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision.js";
import type { LogDecision } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision-model.js";
import type { LogDecisionCommand } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { RunDecisionWireSchema, type RunDecisionWire } from "../../../../../src/models/dashboard/run-decision.js";
import { exampleDecision } from "../../../../support/fixtures/dashboard/run-panel-story-fixtures.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => { await act(async () => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

async function draw(props: Parameters<typeof DecisionCard>[0]) {
  host ??= document.body.appendChild(document.createElement("div"));
  root ??= createRoot(host);
  await act(async () => root!.render(createElement(DecisionCard, props)));
  return host;
}

const ANSWERS: readonly [LogDecisionCommand, string, string][] = [
  [{ state: "pending" }, "status", "Pending"],
  [{ state: "refused", feedback: "The run changed. Read the newest question." }, "alert", "The run changed. Read the newest question."],
  [{ state: "settled", feedback: "Checked. Still unclear." }, "status", "Checked. Still unclear."],
];

describe("the answer's state at its question", () => {
  it.each(ANSWERS)("says $state inside the decision form", async (command, role, text) => {
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(createElement(TooltipProvider, null, createElement(LogDecisionBlock, { decision: exampleDecision("review-identity"), command }))));
    const notice = host.querySelector(`form [role="${role}"]`);
    assert.equal(notice?.textContent, text);
    assert.doesNotMatch(notice?.innerHTML ?? "", /--ds-success-fg/u);
  });

  it("brings a refusal into view once, when it arrives", async () => {
    const seen: unknown[] = [];
    const scroll = vi.fn((options: unknown) => { seen.push(options); });
    Reflect.set(Element.prototype, "scrollIntoView", scroll);
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    const show = (command: LogDecisionCommand, key = "first") => act(async () => root!.render(
      createElement(TooltipProvider, null, createElement(LogDecisionBlock, { key, decision: exampleDecision("review-identity"), command }))));
    await show({ state: "pending" });
    assert.deepEqual(seen, []);
    await show({ state: "refused", feedback: "Refused." });
    await show({ state: "refused", feedback: "Refused." });
    assert.deepEqual(seen, [{ block: "nearest" }]);
    host.setAttribute("role", "region");
    const nextFrame = () => act(async () => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    await show({ state: "refused", feedback: "Refused." }, "reopened");
    await nextFrame();
    assert.equal(seen.length, 1);
    const bounds = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return new DOMRect(0, 0, 400, this === host ? 200 : 300);
    });
    await show({ state: "refused", feedback: "Refused." }, "clipped");
    await nextFrame();
    await show({ state: "refused", feedback: "Refused." }, "clipped");
    await nextFrame();
    assert.deepEqual(seen, [{ block: "nearest" }, { block: "nearest" }]);
    bounds.mockRestore();
    assert.ok(document.activeElement === document.body);
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  });
});

async function drawDifferences(spreadsheetDifferences: RunDecisionWire["spreadsheetDifferences"]) {
  const title = "3 values differ from the spreadsheet";
  const decision: LogDecision = { title, state: "review", served: RunDecisionWireSchema.parse({ type: "review-before-write", title, choiceLabel: "Next step",
    options: [{ id: "continue", label: "Continue anyway", send: { via: "gate-arm", gateNodeId: "review", expectedVersion: 1, arm: "continue" } }],
    spreadsheetDifferences }) };
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(createElement(TooltipProvider, null, createElement(LogDecisionBlock, { decision, onAnswer: () => undefined, onCancel: () => undefined }))));
  return host;
}

describe("DecisionCard", () => {
  it("keeps the card when answered and swaps the actions for one outcome line; preview shows no actions", async () => {
    const view = await draw({ title: "Read-back failed", context: "UCPath did not answer.", answered: { outcome: "Retried", kind: "retry", time: "09:41", by: "assistant on behalf of Alex Rivera" } });
    assert.equal(view.querySelector("h4")?.textContent, "Read-back failed");
    assert.equal(view.querySelector("p[data-answered]")?.textContent, "Retried · 09:41 · assistant on behalf of Alex Rivera");
    assert.equal(view.querySelectorAll("button").length, 0);
    await draw({ title: "Which Bea Morrow is this run about?", preview: true });
    assert.equal(view.querySelectorAll("button").length, 0);
  });

  it("draws a pick like every other question: the table's name as a plain title, the table and the buttons in one card", async () => {
    const view = await draw({ title: "Which Bea Morrow is this run about?", heading: "Matching rows", onCancel: () => undefined, children: createElement("table", { "aria-label": "Matching rows" }) });
    const form = view.querySelector("form");
    assert.equal(form?.getAttribute("aria-label"), "Which Bea Morrow is this run about?");
    assert.equal(form?.textContent, "Matching rowsConfirmCancel run");
    assert.equal(form?.children.length, 1, "one card holds the title, the table and the buttons");
    assert.ok(view.querySelector("h4 svg") === null, "the title has no icon");
    assert.ok(view.querySelector("h4")?.classList.contains("text-heading"));
  });

  it("hides Cancel run when the run cannot be cancelled", async () => {
    const view = await draw({ title: "Which Bea Morrow is this run about?" });
    assert.deepEqual([...view.querySelectorAll("button")].map(button => button.textContent), ["Confirm"]);
  });

  it("shows every differing value of each worksheet row and names an empty one Blank", async () => {
    const view = await drawDifferences([
      { source: "Roster › Fall, row 2", rows: [{ label: "Legal name", run: "Morgan, Alex", spreadsheet: "Morgan, Alexis" }, { label: "Department", run: "Dining", spreadsheet: "" }] },
      { source: "Roster › Spring, row 9", rows: [{ label: "Legal name", run: "Morgan, Alex", spreadsheet: "Morgan, A." }] },
    ]);
    assert.deepEqual([...view.querySelectorAll("form p")].map(line => line.textContent), ["Roster › Fall, row 2", "Roster › Spring, row 9"]);
    assert.deepEqual([...view.querySelectorAll("table")].map(table => table.getAttribute("aria-label")),
      ["Run and Spreadsheet values, Roster › Fall, row 2", "Run and Spreadsheet values, Roster › Spring, row 9"]);
    assert.deepEqual([...view.querySelectorAll("thead tr")].map(row => row.textContent), ["FieldRunSpreadsheet", "FieldRunSpreadsheet"]);
    assert.deepEqual([...view.querySelectorAll("tbody tr")].map(row => [...row.children].map(cell => cell.textContent)), [
      ["Legal name", "Morgan, Alex", "Morgan, Alexis (differs)"], ["Department", "Dining", "Blank (differs)"], ["Legal name", "Morgan, Alex", "Morgan, A. (differs)"],
    ]);
    assert.deepEqual([...view.querySelectorAll("button")].map(button => [button.textContent, button.disabled]), [["Continue anyway", false], ["Cancel run", false]]);
  });

  it("keeps a field that differs twice in one worksheet row and two sources that read the same", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const source = "Protected value › Fall, row 2";
    const first = { label: "Legal name", run: "Morgan, Alex", spreadsheet: "Morgan, A." };
    const second = { ...first, run: "Morgan, Alexis" };
    const view = await drawDifferences([{ source, rows: [first, second] }, { source, rows: [first] }]);
    assert.deepEqual([...view.querySelectorAll("tbody tr")].map(row => row.querySelector("td")?.textContent), [first.run, second.run, first.run]);
    assert.deepEqual(errors.mock.calls, []);
    errors.mockRestore();
  });
});
