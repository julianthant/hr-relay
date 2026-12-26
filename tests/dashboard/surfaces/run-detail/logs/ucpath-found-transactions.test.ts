// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, vi } from "vitest";
import { ServedDraftsContext, type LogDecision } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision-model.js";
import { LogDecisionBlock } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision.js";
import { UcpathFoundTransactions } from "../../../../../src/dashboard/surfaces/run-detail/logs/ucpath-found-transactions.js";
import { exampleDecision, FOUND_TRANSACTIONS } from "../../../../support/fixtures/dashboard/run-panel-story-fixtures.js";
import { mountRunWiring } from "../../../../support/helpers/dashboard/run-wiring-harness.js";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";

const mount = mountRunWiring();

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

function question() {
  const drafts = new Map();
  const onAnswer = vi.fn();
  return (findings: LogDecision["findings"], writeKey = "first", refused = false) => createElement(TooltipProvider, null,
    createElement(ServedDraftsContext.Provider, { value: drafts }, createElement(LogDecisionBlock, {
      decision: { ...exampleDecision("parked"), screenshots: undefined, findings, writeKey, attempt: 2 },
      onAnswer, command: refused ? { state: "refused", feedback: "Could not confirm the transaction" } : undefined,
    })));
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
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, " T009000002 ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => root.render(card(true)));
    assert.ok(input.isConnected && input.disabled);
    assert.equal(document.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled, true);
    await act(async () => root.render(card(false)));
    await click("Saved as T009000002");
    await click("Saved in UCPath");
    const item = document.querySelector<HTMLElement>('[role="menuitemradio"][aria-label="Check again"]');
    assert.ok(item);
    await act(async () => item.click());
    await click("Confirm");
    assert.deepEqual(onAnswer.mock.calls, [[saved, { text: "T009000001" }], [saved, { text: " T009000002 " }], [check, {}]]);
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
    const input = field();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "T123456789012");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => root.render(card({ state: "unavailable" }, "first", true)));
    assert.equal(field().value, "T123456789012");
    assert.equal(document.querySelector('button[type="submit"]')?.textContent, "Saved");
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
      assert.equal(form.querySelector('button[type="submit"]')?.textContent, "Confirm");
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
