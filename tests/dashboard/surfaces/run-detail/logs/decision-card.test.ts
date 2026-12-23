// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, it, vi } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { DecisionCard } from "../../../../../src/dashboard/surfaces/run-detail/logs/decision-card.js";
import { LogDecisionBlock } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision.js";
import type { LogDecisionCommand } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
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

const replay = () => undefined;
const ANSWERS: readonly [LogDecisionCommand, string, string][] = [
  [{ state: "pending" }, "status", "Pending"],
  [{ state: "uncertain", feedback: "Not confirmed yet.", replay }, "status", "Not confirmed yet.Replay exact decision"],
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
    await show({ state: "refused", feedback: "Refused." }, "reopened");
    assert.equal(seen.length, 1);
    assert.ok(document.activeElement === document.body);
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  });
});

describe("DecisionCard", () => {
  it("confirms on Enter, refuses while disabled, cancels only from Cancel run, and ignores Escape", async () => {
    const calls: string[] = [];
    const props = { title: "Did the termination save in UCPath?", onConfirm: () => calls.push("confirm"), onCancel: () => calls.push("stop"),
      children: createElement("input", { "aria-label": "Transaction number" }) };
    const view = await draw({ ...props, confirm: { disabled: true } });
    const input = view.querySelector("input")!;
    const enter = () => act(async () => { input.form!.requestSubmit(); });
    await enter();
    assert.deepEqual(calls, []);
    await draw({ ...props, confirm: { disabled: false } });
    await enter();
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    const stop = [...view.querySelectorAll("button")].find(button => button.textContent === "Cancel run")!;
    await act(async () => stop.click());
    assert.deepEqual(calls, ["confirm", "stop"]);
  });

  it("keeps the card when answered and swaps the actions for one outcome line; preview shows no actions", async () => {
    const view = await draw({ title: "Read-back failed", context: "UCPath did not answer.", answered: { outcome: "Retried", kind: "retry", time: "09:41", by: "assistant on behalf of Alex Rivera" } });
    assert.equal(view.querySelector("h4")?.textContent, "Read-back failed");
    assert.equal(view.querySelector("p[data-answered]")?.textContent, "Retried · 09:41 · assistant on behalf of Alex Rivera");
    assert.equal(view.querySelectorAll("button").length, 0);
    await draw({ title: "Which Bea Morrow is this run about?", preview: true });
    assert.equal(view.querySelectorAll("button").length, 0);
  });

  it("draws an inline pick without a box, names its form with the question and hides Cancel run when the run cannot be cancelled", async () => {
    const view = await draw({ title: "Which Bea Morrow is this run about?", context: "UCPath found 3 people.", inline: true, children: createElement("table", { "aria-label": "Search results" }) });
    assert.equal(view.querySelector("form")?.className.includes("border"), false);
    assert.equal(view.querySelector("form")?.getAttribute("aria-label"), "Which Bea Morrow is this run about?");
    assert.equal(view.querySelector("form")?.textContent, "UCPath found 3 people.Confirm");
    assert.equal(view.querySelector("form")?.firstElementChild?.tagName, "TABLE");
    assert.deepEqual([...view.querySelectorAll("button")].map(button => button.textContent), ["Confirm"]);
  });

  it("draws nothing between the table and the buttons of an inline pick without a context", async () => {
    const view = await draw({ title: "Which Bea Morrow is this run about?", inline: true, onCancel: () => undefined, children: createElement("table", { "aria-label": "Search results" }) });
    const [table, actions, ...rest] = view.querySelector("form")?.children ?? [];
    assert.equal(table?.tagName, "TABLE");
    assert.deepEqual([...actions?.children ?? []].map(button => button.textContent), ["Confirm", "Cancel run"]);
    assert.equal(rest.length, 0);
  });
});
