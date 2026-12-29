// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, vi } from "vitest";
import { z } from "zod";
import { DecisionOptionWireSchema } from "../../../../../src/models/dashboard/run-decision.js";
import { ServedDraftsContext, type LogDecision } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision-model.js";
import { LogDecisionBlock } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision.js";
import { UcpathFoundTransactions } from "../../../../../src/dashboard/surfaces/run-detail/logs/ucpath-found-transactions.js";
import { exampleDecision, FOUND_TRANSACTIONS } from "../../../../support/fixtures/dashboard/run-panel-story-fixtures.js";
import { mountRunWiring } from "../../../../support/helpers/dashboard/run-wiring-harness.js";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";

const mount = mountRunWiring();
const answerCalls = z.array(z.tuple([DecisionOptionWireSchema, z.strictObject({ text: z.string().optional() })]));

function field() {
  const input = document.querySelector<HTMLInputElement>('input[placeholder="T00000000"]');
  assert.ok(input);
  assert.equal(input.labels?.[0]?.textContent, "Transaction number");
  return input;
}

async function choose(from: string, to: string) {
  const trigger = document.querySelector<HTMLButtonElement>(`button[aria-label="${from} Answer"]`);
  assert.ok(trigger && !trigger.disabled);
  await act(async () => trigger.click());
  const items = document.querySelectorAll<HTMLElement>(`[role="menuitemradio"][aria-label="${to}"]`);
  assert.equal(items.length, 1);
  assert.notEqual(items[0].getAttribute("aria-disabled"), "true");
  await act(async () => items[0].click());
}

function question(onAnswer = vi.fn()) {
  const drafts = new Map();
  const { served, ...decision } = exampleDecision("parked");
  assert.ok(served);
  return (findings: LogDecision["findings"], writeKey = "first", refused = false, { checkId = "old", idle = true } = {}) => createElement(TooltipProvider, null,
    createElement(ServedDraftsContext.Provider, { value: drafts }, createElement(LogDecisionBlock, {
      decision: { ...decision, screenshots: undefined, findings, writeKey, attempt: 2, checkId,
        served: idle ? served : { ...served, options: served.options.filter(option => option.id !== "check-again") } },
      onAnswer, command: refused ? { state: "refused", feedback: "Could not confirm the transaction" } : undefined,
    })));
}

async function enterNumber(value: string) {
  const input = field();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submit() {
  const button = document.querySelector<HTMLButtonElement>('button[type="submit"]');
  assert.ok(button);
  await act(async () => button.click());
}

async function pickRow() {
  const radio = document.querySelector<HTMLInputElement>('input[type="radio"]:enabled');
  assert.ok(radio);
  await act(async () => radio.click());
  assert.equal(field().value, "T009000001");
}


describe("Found UCPath transactions", () => {
  it("distinguishes a general check from confirming a saved transaction by number", async () => {
    const onAnswer = vi.fn();
    const decision = { ...exampleDecision("parked"), screenshots: undefined, findings: FOUND_TRANSACTIONS, attempt: 1 };
    const saved = decision.served?.options.find(option => option.id === "saved");
    const check = decision.served?.options.find(option => option.id === "check-again");
    assert.ok(saved && check);
    const card = (pending: boolean) => createElement(TooltipProvider, null, createElement(LogDecisionBlock, {
      decision, onAnswer, command: pending ? { state: "pending" } : undefined,
    }));
    const root = await mount(card(false));
    assert.match(document.body.textContent, /Some matches need verification/u);
    assert.doesNotMatch(document.body.textContent, /Attempt 1/u);
    const click = async (label: string) => {
      const button = Array.from(document.querySelectorAll("button")).find(item => item.textContent === label);
      assert.ok(button);
      await act(async () => button.click());
    };
    const radios = [...document.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    assert.deepEqual(radios.map(radio => radio.disabled), [false, true, true, true, true]);
    await act(async () => radios[0].click());
    const input = field();
    assert.equal(input.value, "T009000001");
    await click("Saved as T009000001");
    await enterNumber(" T009000002 ");
    await act(async () => root.render(card(true)));
    assert.ok(input.isConnected && input.disabled);
    assert.ok(document.querySelector('button[aria-label$=" Answer"]') === null);
    assert.match(document.body.textContent, /Saved in UCPath/u);
    assert.equal(document.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled, true);
    await act(async () => root.render(card(false)));
    await click("Saved as T009000002");
    await click("Saved in UCPath");
    const item = document.querySelector<HTMLElement>('[role="menuitemradio"][aria-label="Check again"]');
    assert.ok(item);
    await act(async () => item.click());
    assert.equal(document.querySelector('button[type="submit"]')?.textContent, "Check again");
    await submit();
    assert.deepEqual(onAnswer.mock.calls, [[saved, { text: "T009000001" }], [saved, { text: " T009000002 " }], [check, {}]]);
  });

  it.each(["loading", "checking"] as const)("shows the chosen answer as text while %s and restores the picker", async state => {
    const card = question();
    const root = await mount(card(FOUND_TRANSACTIONS));
    await choose("Saved in UCPath", "Check again");
    await act(async () => root.render(card({ state })));
    assert.ok(document.querySelector('button[aria-label$=" Answer"]') === null);
    assert.match(document.body.textContent, /Check againFiles nothing/u);
    assert.equal(document.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled, true);
    await act(async () => root.render(card(FOUND_TRANSACTIONS)));
    await choose("Check again", "Saved in UCPath");
  });

  it.each([undefined, { state: "unavailable" }, { state: "checking" }] as const)(
    "lists the served choices of a read-only save with no recommendation and selects none (%j)", async findings => {
      const { served, ...parked } = exampleDecision("parked");
      assert.ok(served);
      const cancel = DecisionOptionWireSchema.parse({ id: "cancel-run", label: "Cancel run", send: { via: "row-action", actionKey: "cancel" } });
      const options = [...served.options.map(({ recommended: _recommended, ...option }) => option), cancel];
      const decision = { ...parked, screenshots: undefined, findings, served: { ...served, options } };
      const card = (onAnswer?: () => void) => createElement(TooltipProvider, null, createElement(LogDecisionBlock, { decision, onAnswer }));
      const root = await mount(card());
      const list = document.querySelector('form ul[aria-label="Answer"]');
      assert.deepEqual([...list?.querySelectorAll("li") ?? []].map(item => [...item.children].map(line => line.textContent)),
        served.options.map(option => [option.label, option.hint].filter(text => text !== undefined)));
      assert.match(document.querySelector("form")?.textContent ?? "", /AnswerNone selected/u);
      assert.equal(document.querySelectorAll('form button:enabled, form input, form [aria-checked="true"]').length, 0);
      assert.equal(document.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled, true);
      if (findings?.state === "checking") return;
      await act(async () => root.render(card(() => undefined)));
      assert.equal(document.querySelectorAll("form ul").length, 0);
      assert.equal(document.querySelector<HTMLButtonElement>('button[aria-label="Answer"]')?.disabled, false);
      assert.equal(document.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled, true);
    });

  it("requires a fresh number after Check again replaces the check", async () => {
    const send = vi.fn(), card = question(send);
    const root = await mount(card(FOUND_TRANSACTIONS));
    await enterNumber("T009000001");
    await choose("Saved in UCPath", "Check again");
    await submit();
    await act(async () => root.render(card({ ...FOUND_TRANSACTIONS, rows: [] }, "first", false, { checkId: "new" })));
    await choose("Check again", "Saved in UCPath");
    assert.equal(field().value, "");
    await submit();
    await enterNumber("T123456");
    await submit();
    assert.deepEqual(answerCalls.parse(send.mock.calls).map(([option, answer]) => [option.id, answer]), [["check-again", {}], ["saved", { text: "T123456" }]]);
  });

  it.each(["T654321", ""])("keeps the latest edit %j and focus as Check again leaves and returns", async value => {
    const send = vi.fn(), card = question(send);
    const root = await mount(card(FOUND_TRANSACTIONS));
    await enterNumber("T123456");
    const input = field();
    input.focus();
    await act(async () => root.render(card(FOUND_TRANSACTIONS, "first", false, { idle: false })));
    assert.ok(document.activeElement === input);
    assert.equal(document.querySelector<HTMLInputElement>('input[type="radio"]')?.disabled, true);
    assert.equal(field().value, "T123456");
    await enterNumber(value);
    await act(async () => root.render(card(FOUND_TRANSACTIONS)));
    assert.ok(document.activeElement === input);
    assert.equal(field().value, value);
    await submit();
    assert.deepEqual(answerCalls.parse(send.mock.calls).map(([option, answer]) => [option.id, answer]), value ? [["saved", { text: value }]] : []);
  });

  it("clears a picked number when a new check returns the same row", async () => {
    const send = vi.fn(), card = question(send);
    const root = await mount(card(FOUND_TRANSACTIONS));
    await pickRow();
    await act(async () => root.render(card(FOUND_TRANSACTIONS, "first", false, { checkId: "new" })));
    assert.equal(field().value, "");
    await submit();
    assert.deepEqual(send.mock.calls, []);
  });

  it("drops the picked number after Check again even if the same row returns", async () => {
    const card = question();
    const root = await mount(card(FOUND_TRANSACTIONS));
    await pickRow();
    await choose("Saved in UCPath", "Check again");
    await act(async () => document.querySelector<HTMLButtonElement>('button[type="submit"]')?.click());
    await act(async () => root.render(card({ ...FOUND_TRANSACTIONS, rows: [] })));
    assert.match(document.body.textContent, /No matching transactions/u);
    await choose("Check again", "Saved in UCPath");
    assert.equal(field().value, "");
    assert.equal(document.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled, true);
    await act(async () => root.render(card(FOUND_TRANSACTIONS)));
    assert.equal(field().value, "");
  });

  it.each([
    { state: "unavailable" }, { state: "checking" }, { ...FOUND_TRANSACTIONS, rows: [] },
    { ...FOUND_TRANSACTIONS, authoritative: false },
    { ...FOUND_TRANSACTIONS, rows: [{ ...FOUND_TRANSACTIONS.rows[0], detailVerified: false }] },
  ] as const)("clears an ineligible pick permanently (%#)", async findings => {
    const card = question();
    const root = await mount(card(FOUND_TRANSACTIONS));
    await pickRow();
    await act(async () => root.render(card(findings)));
    assert.equal(field().value, "");
    await act(async () => root.render(card(FOUND_TRANSACTIONS)));
    assert.equal(field().value, "");
  });

  it("keeps typed numbers through refusal only for the same save", async () => {
    const card = question();
    const root = await mount(card(FOUND_TRANSACTIONS));
    await pickRow();
    await enterNumber("T123456789012");
    await act(async () => root.render(card({ state: "unavailable" }, "first", true)));
    assert.equal(field().value, "T123456789012");
    assert.equal(document.querySelector('button[type="submit"]')?.textContent, "Saved as T123456789012");
    await act(async () => root.render(card(FOUND_TRANSACTIONS, "second")));
    assert.equal(field().value, "");
    await act(async () => root.render(card(FOUND_TRANSACTIONS)));
    assert.equal(field().value, "T123456789012");
  });

  it.each([{ state: "unavailable" }, { ...FOUND_TRANSACTIONS, authoritative: false }] as const)(
    "offers one check that files nothing beside the second attempt ($state)", async findings => {
      await mount(question()(findings));
      const form = document.querySelector("form");
      assert.ok(form);
      assert.match(form.textContent, /Attempt 2/u);
      assert.doesNotMatch(form.textContent, /Files nothing|Attempt 1/u);
      await choose("Saved in UCPath", "Check again");
      assert.equal(form.textContent.match(/Files nothing/gu)?.length, 1);
      assert.equal(form.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled, false);
      assert.equal(form.querySelector('button[type="submit"]')?.textContent, "Check again");
    });

  it("shows a single failed read beside the lookup and keeps resubmission off", () => {
    const markup = renderToStaticMarkup(createElement(UcpathFoundTransactions, { presentation: { state: "unavailable" } }));
    assert.equal(markup.match(/Could not confirm submission/gu)?.length, 1);
    assert.doesNotMatch(markup, /<form|<button|<input/u);
  });

  it.each([[false, true], [true, false]])("does not read an empty unproved list as none or as unchecked (complete %s, authoritative %s)", (complete, authoritative) => {
    const markup = renderToStaticMarkup(createElement(UcpathFoundTransactions, {
      presentation: { state: "found", complete, authoritative, rows: [] },
    }));
    assert.match(markup, /No matches confirmed yet/u);
    assert.doesNotMatch(markup, /<table|<form|<button/u);
    assert.doesNotMatch(markup, /Not checked yet|No matching transactions/u);
  });
});
