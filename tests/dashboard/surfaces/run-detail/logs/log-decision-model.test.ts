// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, it } from "vitest";
import { logDecisionExamples } from "../../../../support/fixtures/dashboard/log-preview/log-decision-fixture";
import { answeredOutcome, answeredRow, choiceOptions, decisionAnswerValid, lookupTyped, recommendedOption } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision-model.js";
import { LogDecisionBlock, type DecisionAnswerHandler } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision.js";
import { type LogEntry } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { RunDecisionWireSchema } from "../../../../../src/models/dashboard/run-decision.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); });
function example(id: string): Extract<LogEntry, { kind: "decision" }> { const entry: LogEntry | undefined = logDecisionExamples.find(item => item.id === id)?.entry; assert.ok(entry && entry.kind === "decision"); return entry; }
function served(id: string) { const decision = example(id).decision.served; assert.ok(decision, id); return decision; }
function option(id: string, optionId: string) { const found = served(id).options.find(item => item.id === optionId); assert.ok(found, optionId); return found; }
async function mount(id: string, onAnswer?: DecisionAnswerHandler, onCancel?: () => void) {
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(createElement(LogDecisionBlock, { decision: example(id).decision, onAnswer, onCancel })));
}
const button = (label: string) => { const el = [...document.querySelectorAll("button")].find(item => item.textContent === label); assert.ok(el, label); return el; };
const type = async (input: HTMLInputElement, value: string) => act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });

describe("served log decisions", () => {
  it("serves every approved example as a valid decision", () => {
    const approvedIds = [
      "parked", "parked-read-back", "parked-kuali", "write-absent", "park-unavailable",
      "failure-no-write", "employee-not-found", "document-not-found", "failure-prepared",
      "failure-attempting", "failure-committed", "failure-verified", "failure-unknown",
      "identity-mismatch", "implementation", "failure-unavailable", "review-identity",
      "review-candidates", "review-employment", "review-fields", "review-held",
      "authority-changed", "transport-unknown", "screenshot-unavailable", "screenshot-person",
    ];
    for (const id of approvedIds) RunDecisionWireSchema.parse(served(id));

    const examples: readonly { entry: LogEntry }[] = logDecisionExamples;
    const servedIds = examples
      .filter(({ entry }) => entry.kind === "decision" && entry.decision.served !== undefined)
      .map(({ entry }) => entry.id);
    assert.deepEqual(servedIds.sort(), approvedIds.sort());
  });
  it("preselects the served recommended option and keeps Cancel run out of the choices", () => {
    assert.equal(recommendedOption(served("employee-not-found"))?.id, "employee-not-found-enter");
    assert.deepEqual(choiceOptions(served("review-candidates")).map(item => item.id), ["review-candidates-0"]);
    const cancel = option("review-candidates", "cancel-run");
    assert.deepEqual(cancel.send, { via: "row-action", actionKey: "cancel" }, "Cancel run sends its own descriptor");
    assert.ok(choiceOptions(served("review-candidates")).every(item => item.id !== cancel.id), "Cancel run is never a dropdown choice");
  });
  it("leaves a parked write unselected when Relay serves no recommendation", async () => {
    const original = served("parked-kuali");
    const options = original.options.map(({ recommended: _recommended, ...option }) => option);
    const decision = { ...original, options };
    assert.equal(recommendedOption(decision), undefined);
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root?.render(createElement(LogDecisionBlock, {
      decision: { ...example("parked-kuali").decision, served: decision },
      onAnswer: () => assert.fail("An unselected answer must never be sent"),
    })));
    assert.ok(button("Choose an answer"));
    assert.equal(button("Confirm").disabled, true);
  });
  it("requires only the selected option's answer", () => {
    const saved = option("parked", "saved");
    for (const text of [undefined, " ", "SIM-042", "T"]) assert.equal(decisionAnswerValid(saved, text === undefined ? {} : { text }), false, String(text));
    assert.equal(decisionAnswerValid(saved, { text: " T00042871 " }), true);
    assert.equal(decisionAnswerValid(option("parked", "not-saved"), {}), true, "Not saved needs no answer of its own");
    assert.equal(decisionAnswerValid(option("parked-kuali", "saved"), {}), true, "a system without numbers is re-read as it is");
    const date = option("review-fields", "review-fields-0");
    for (const value of ["", "9/25/2026", "2026-02-30", "2026-99-99"]) assert.equal(decisionAnswerValid(date, { date: value }), false);
    assert.equal(decisionAnswerValid(date, { date: "2026-09-25" }), true);
    const eid = option("employee-not-found", "employee-not-found-enter");
    for (const value of ["", "   ", "1023456", "1023456a"]) assert.equal(decisionAnswerValid(eid, { text: value }), false);
    assert.equal(decisionAnswerValid(eid, { text: " 10873698 " }), true);
    assert.equal(decisionAnswerValid(option("employee-not-found", "employee-not-found-check"), {}), true);
  });
  it("accepts a picked row or a typed value that names a served row, never both or neither", () => {
    const pick = option("review-candidates", "review-candidates-0");
    assert.equal(decisionAnswerValid(pick, {}), false);
    assert.equal(decisionAnswerValid(pick, { candidate: "10000042" }), true);
    assert.equal(decisionAnswerValid(pick, { candidate: "unlisted" }), false);
    assert.equal(decisionAnswerValid(pick, { typed: "10000077" }), true);
    assert.equal(decisionAnswerValid(pick, { typed: "10000123" }), false);
    assert.equal(decisionAnswerValid(pick, { typed: "1000" }), false);
    assert.equal(decisionAnswerValid(pick, { candidate: "10000042", typed: "10000077" }), false);
    assert.equal(answeredRow(pick, { typed: " 10000077 " })?.name, "Morgan, Alexis");
    assert.ok(pick.input?.kind === "candidate" && pick.input.table.typed !== undefined);
    const rows = pick.input.table.rows.map((row, index) => ({ ...row, rowNumber: index + 1 }));
    const table = { ...pick.input.table, rows, typed: { ...pick.input.table.typed, pattern: "^\\d{1,8}$" } };
    const numbered = { ...pick, input: { ...pick.input, table } };
    assert.equal(answeredRow(numbered, { typed: "3" })?.name, "Morgan, Alexis", "a typed row number names that served row");
    assert.equal(decisionAnswerValid(numbered, { typed: "4" }), false, "a row number with no served row is refused");
    assert.equal(decisionAnswerValid(numbered, { typed: "3a" }), false, "a value outside the served pattern is refused");
  });
  it("accepts any pattern-valid typed value on a lookup fill row, which names no row", () => {
    const pick = option("review-candidates", "review-candidates-0");
    assert.ok(pick.input?.kind === "candidate" && pick.input.table.typed !== undefined);
    const lookup = { ...pick, input: { ...pick.input, table: { ...pick.input.table, typed: { ...pick.input.table.typed, lookup: true as const } } } };
    assert.equal(decisionAnswerValid(lookup, { typed: " 10000123 " }), true);
    assert.equal(lookupTyped(lookup.input.table, " 10000123 "), "10000123");
    assert.equal(lookupTyped(lookup.input.table, "1000"), undefined, "a lookup value is valid only by the served pattern");
    assert.equal(decisionAnswerValid(lookup, { typed: "1000" }), false);
    assert.equal(decisionAnswerValid(lookup, { candidate: "10000042", typed: "10000123" }), false);
    assert.equal(lookupTyped(pick.input.table, "10000123"), undefined, "a row-naming fill row never starts a lookup");
  });
  it("never offers a submit retry while the result is unknown", () => {
    for (const id of ["parked", "parked-kuali", "park-unavailable", "failure-attempting", "failure-unknown", "transport-unknown"]) {
      assert.ok(served(id).options.every(item => !/retry/iu.test(item.label)), id);
    }
  });
  it("collects a typed value and submits only the trimmed text", async () => {
    const calls: unknown[] = [];
    await mount("employee-not-found", (picked, answer) => calls.push([picked.id, answer]));
    assert.equal(button("Confirm").disabled, true);
    assert.ok(button("Enter EID"));
    await type(document.querySelector('input[type="text"], input:not([type])') as HTMLInputElement, " 10873698 ");
    assert.equal(button("Confirm").disabled, false);
    await act(async () => button("Confirm").click());
    assert.deepEqual(calls, [["employee-not-found-enter", { text: " 10873698 " }]]);
  });
  it("asks for the transaction number only under Saved, and sends Saved with the typed number", async () => {
    const calls: unknown[] = [];
    await mount("parked", (picked, answer) => calls.push([picked.id, answer]));
    assert.equal(button("Confirm").disabled, true);
    const input = document.querySelector('input:not([type="radio"])') as HTMLInputElement;
    assert.equal(input.placeholder, "T00000000");
    await type(input, "SIM-042");
    assert.equal(button("Confirm").disabled, true);
    await type(input, "T00042871");
    assert.equal(button("Confirm").disabled, false);
    await act(async () => button("Confirm").click());
    assert.deepEqual(calls, [["saved", { text: "T00042871" }]]);
  });
  it("closes a failure after a write with Mark as failed and offers no note", async () => {
    assert.deepEqual(choiceOptions(served("failure-committed")).map(item => [item.id, item.label]), [["mark-as-failed", "Mark as failed"]]);
    assert.equal(recommendedOption(served("failure-committed"))?.id, "mark-as-failed");
    const calls: unknown[] = [];
    await mount("failure-committed", (picked, answer) => calls.push([picked.id, answer]));
    assert.equal(button("Mark as failed").disabled, false);
    await act(async () => button("Mark as failed").click());
    assert.deepEqual(calls, [["mark-as-failed", {}]]);
  });
  it("cancels the run only from Cancel run", async () => {
    const calls: string[] = [];
    await mount("failure-no-write", () => calls.push("answer"), () => calls.push("cancel"));
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await act(async () => button("Cancel run").click());
    assert.deepEqual(calls, ["cancel"]);
  });
  it("shows the failed action, last completed action and all browsers", async () => {
    await mount("failure-prepared");
    assert.match(document.body.textContent ?? "", /The date field could not be filled/u);
    assert.match(document.body.textContent ?? "", /While trying to enter last day worked/u);
    assert.match(document.body.textContent ?? "", /Last completed · Employee and employment record confirmed/u);
    assert.equal(document.querySelectorAll("figure").length, 3);
    assert.equal(button("Correct date").disabled, true);
  });
  it("draws a decision with no served options as evidence only", async () => {
    await mount("configuration", () => {});
    assert.match(document.body.textContent ?? "", /UCPath did not open. No screenshot was captured/u);
    assert.equal(document.querySelector("button") === null, true);
    assert.equal(document.querySelector("figure") === null, true);
  });
  it("shows no Confirm when a served failure has no choice, and locks the date without an answer handler", async () => {
    const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    const base = example("failure-no-write").decision;
    await act(async () => root?.render(createElement(LogDecisionBlock, { decision: { ...base, served: { ...served("failure-no-write"), options: [] } }, onAnswer: () => undefined })));
    assert.equal(host.textContent?.includes("Confirm"), false);
    await act(async () => root?.render(createElement(LogDecisionBlock, { decision: example("review-fields").decision })));
    assert.equal(document.querySelector('[role="spinbutton"]')?.getAttribute("aria-disabled"), "true");
  });
  it("keeps an answered decision's card and prints one outcome line with who answered", async () => {
    const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    const base = example("failure-no-write").decision;
    await act(async () => root?.render(createElement(LogDecisionBlock, { decision: { ...base, answered: { optionId: "check-again", label: "Check again", at: "2026-08-03T16:41:05.000Z" as never, actor: { kind: "assistant", onBehalfOf: { name: "Alex Rivera" } } } } })));
    assert.match(host.querySelector("p[data-answered]")?.textContent ?? "", /^Retried · \d{1,2}:\d\d [AP]M · assistant on behalf of Alex Rivera$/u);
    assert.ok(host.querySelector("h4"));
    assert.deepEqual([...host.querySelectorAll("button")].map(button => button.textContent).filter(text => /Confirm|Cancel run|Retry|Check again/u.test(text ?? "")), []);
  });
  it("names the outcome from the chosen option", () => {
    const answered = (optionId: string) => ({ optionId, label: "x", at: "2026-08-03T16:41:05.000Z" as never, actor: { kind: "person" as const, name: "Alex Rivera" } });
    assert.deepEqual(answeredOutcome({ answered: answered("approve-lookup-match") }), { outcome: "Match approved", kind: "done" });
    assert.deepEqual(answeredOutcome({ answered: answered("reject-lookup-match") }), { outcome: "Match rejected", kind: "rejected" });
    assert.deepEqual(answeredOutcome({ answered: answered("cancel-run") }), { outcome: "Run cancelled", kind: "cancelled" });
    assert.deepEqual(answeredOutcome({ answered: answered("retry-crm") }), { outcome: "Retried", kind: "retry" });
    assert.deepEqual(answeredOutcome({ answered: answered("saved"), answerNoun: "Transaction", answeredInput: "T0001" }), { outcome: "Transaction confirmed · T0001", kind: "done" });
    const typed = answeredOutcome({ answered: answered("approve-lookup-match"), answeredInput: "10000077" });
    assert.deepEqual(typed, { outcome: "Match confirmed · 10000077", kind: "done" }, "the typed value prints after the noun");
    assert.deepEqual(answeredOutcome({ answered: { ...answered("resolve-write-absent"), label: "Write is absent" } }), { outcome: "Write is absent", kind: "done" });
  });
});
