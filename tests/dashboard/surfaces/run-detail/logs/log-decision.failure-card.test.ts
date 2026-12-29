// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it } from "vitest";
import { RunDecisionWireSchema } from "../../../../../src/models/dashboard/run-decision.js";
import { LogDecisionBlock } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision.js";
import { failureCardFacts, type LogDecision } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision-model.js";
import { IsoInstantSchema } from "../../../../../src/rules/identity/ids.js";
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const retry = RunDecisionWireSchema.parse({ type: "failed-retryable", title: "A step failed", choiceLabel: "Next step",
  options: [{ id: "retry", label: "Retry step", hint: "Nothing was written.", send: { via: "action", actionKey: "retry-failed-step" } }] });
const noRetry = RunDecisionWireSchema.parse({ type: "failed-retryable", title: "A step failed", options: [] });
const base: LogDecision = { title: "Read timecard", state: "failed", message: "The page did not load.", footer: "No changes were made.",
  ...failureCardFacts({ title: "Read timecard", observation: "x", attemptedAction: "Open timecard", lastCompleted: "Read employee ID", field: { label: "Employee ID", value: "field-value-1", outcome: "Read" } }) };

const mount = async (decision: LogDecision, handlers: { onAnswer?: () => void; onCancel?: () => void } = {}) => {
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  await act(async () => root.render(createElement(LogDecisionBlock, { decision, onAnswer: handlers.onAnswer ?? (() => undefined), onCancel: handlers.onCancel ?? (() => undefined) })));
  return { host, done: async () => { await act(async () => root.unmount()); host.remove(); } };
};
const buttons = (host: HTMLElement) => [...host.querySelectorAll<HTMLButtonElement>("button")].map(button => button.textContent);

it("maps served failure display facts onto the card without inventing a missing one", () => {
  assert.deepEqual(failureCardFacts({ title: "T", observation: "o", attemptedAction: "Read timecard", lastCompleted: "Read employee ID", field: { label: "Employee ID", value: "1", outcome: "Read" } }),
    { attemptedAction: "Read timecard", lastCompleted: "Read employee ID", field: { label: "Employee ID", value: "1", outcome: "Read" } });
  assert.deepEqual(failureCardFacts({ title: "T", observation: "o" }), {});
  assert.deepEqual(failureCardFacts(undefined), {});
});

it("draws every served fact in the mock's order with Retry step and Cancel run", async () => {
  const sent: string[] = [];
  const { host, done } = await mount({ ...base, served: retry, unavailableCapture: "Screenshot capture is off for this run." }, { onAnswer: () => sent.push("retry"), onCancel: () => sent.push("cancel") });
  try {
    const title = host.querySelector("h4");
    assert.equal(title?.textContent, "Read timecard");
    assert.match(title?.className ?? "", /text-ui-danger/u);
    const text = host.textContent ?? "";
    const order = ["Read timecard", "The page did not load.", "While trying to", "Employee ID", "Screenshot capture is off", "Retry step", "Cancel run"].map(part => text.indexOf(part));
    assert.ok(order.every((at, index) => at >= 0 && (index === 0 || at > order[index - 1])), `facts out of order: ${order.join(",")}`);
    assert.doesNotMatch(text, /Last completed|Read employee ID/u);
    const table = host.querySelector('form table[aria-label="Recorded field"]');
    assert.deepEqual([...table?.querySelectorAll('thead th[scope="col"]') ?? []].map(cell => cell.textContent), ["Field", "Value", "Outcome"]);
    assert.equal(table?.querySelector('tbody th[scope="row"]')?.textContent, "Employee ID");
    assert.deepEqual([...table?.querySelectorAll<HTMLElement>("tbody td") ?? []].map(cell => [cell.dataset.label, cell.textContent]), [["Value", "field-value-1"], ["Outcome", "Read"]]);
    assert.doesNotMatch(table?.textContent ?? "", /differs|Run|Spreadsheet/u);
    assert.equal(host.querySelectorAll(".log-failed-field, .log-last-completed").length, 0);
    assert.deepEqual(buttons(host), ["Retry step", "Cancel run"]);
    const cancel = [...host.querySelectorAll("button")].find(button => button.textContent === "Cancel run");
    assert.doesNotMatch(cancel?.className ?? "", /ghost|bg-transparent/u);
    await act(async () => { [...host.querySelectorAll("button")].find(button => button.textContent === "Retry step")?.click(); });
    await act(async () => { cancel?.click(); });
    assert.deepEqual(sent, ["retry", "cancel"]);
  } finally { await done(); }
});

it("offers no Retry step, no disabled Confirm, no Note box and no Add note when the backend serves no retry", async () => {
  const { host, done } = await mount({ ...base, served: noRetry, unavailableCapture: "No screenshot was taken." });
  try {
    assert.deepEqual(buttons(host), ["Cancel run"]);
    assert.equal(host.querySelector("textarea, input") === null, true);
    assert.doesNotMatch(host.textContent ?? "", /Add note|Note/u);
    assert.match(host.textContent ?? "", /No screenshot was taken\./u);
  } finally { await done(); }
});

it("shows the earlier save, links its run and offers no Retry step when none is served", async () => {
  const context = "An earlier run may already have saved this record. Check and finish it in UCPath. Relay cannot save this record again.";
  const served = RunDecisionWireSchema.parse({ ...noRetry, context, earlierRun: { runId: "00000000-0000-4000-8000-000000000001", day: "2026-11-07" } });
  const { host, done } = await mount({ ...base, message: context, served });
  try {
    const link = host.querySelector("a");
    assert.equal(link?.textContent, "Open the earlier run");
    const target = new URLSearchParams(link.getAttribute("href") ?? "");
    assert.equal(target.get("run"), "00000000-0000-4000-8000-000000000001");
    assert.equal(target.get("day"), "2026-11-07");
    assert.deepEqual(buttons(host), ["Cancel run"]);
    assert.equal(host.textContent?.split("An earlier run may already have saved this record.").length, 2);
    assert.doesNotMatch(host.textContent ?? "", /Nothing was written|No changes were made/u);
  } finally { await done(); }
});

it("uses the table in an answered failed card too and keeps the lines of an unconfirmed write", async () => {
  const at = IsoInstantSchema.parse("2026-11-07T17:41:00.000Z");
  const answered: LogDecision["answered"] = { optionId: "retry", label: "Retry step", at, actor: { kind: "person", name: "Sky Example" } };
  const failed = await mount({ ...base, served: retry, answered });
  try {
    assert.equal(failed.host.querySelectorAll('table[aria-label="Recorded field"]').length, 1);
    assert.doesNotMatch(failed.host.textContent ?? "", /Last completed/u);
  } finally { await failed.done(); }
  const unconfirmed = await mount({ ...base, state: "unconfirmed", served: noRetry });
  try {
    assert.equal(unconfirmed.host.querySelectorAll("table").length, 0);
    assert.match(unconfirmed.host.textContent ?? "", /Last completed · Read employee ID/u);
    assert.equal(unconfirmed.host.querySelector(".log-failed-field strong")?.textContent, "field-value-1");
  } finally { await unconfirmed.done(); }
});

it("leaves out the rows the backend does not serve", async () => {
  const { host, done } = await mount({ title: "Read timecard", state: "failed", message: "The page did not load.", served: retry });
  try {
    assert.doesNotMatch(host.textContent ?? "", /While trying to|Last completed/u);
    assert.equal(host.querySelector(".log-failed-field") === null, true);
  } finally { await done(); }
});

it.each([base.title, base.title.toLowerCase()])("names the failed action once when the title already says %s", async attemptedAction => {
  const { host, done } = await mount({ ...base, attemptedAction, served: retry });
  try {
    assert.equal(host.textContent?.split("Read timecard").length, 2);
    assert.doesNotMatch(host.textContent ?? "", /While trying to/u);
  } finally { await done(); }
});

it("shows a failed step in the danger colour", async () => {
  const { host, done } = await mount({ ...base, served: noRetry });
  try {
    assert.equal(host.querySelector("h4")?.classList.contains("text-ui-danger"), true);
  } finally { await done(); }
});
