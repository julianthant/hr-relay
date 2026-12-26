// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, vi } from "vitest";
import { LogDecisionBlock } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision.js";
import { UcpathFoundTransactions } from "../../../../../src/dashboard/surfaces/run-detail/logs/ucpath-found-transactions.js";
import { exampleDecision, FOUND_TRANSACTIONS } from "../../../../support/fixtures/dashboard/run-panel-story-fixtures.js";
import { mountRunWiring } from "../../../../support/helpers/dashboard/run-wiring-harness.js";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";

const mount = mountRunWiring();

describe("Found UCPath transactions", () => {
  it("distinguishes a general check from confirming a saved transaction by number", async () => {
    const onAnswer = vi.fn();
    const decision = { ...exampleDecision("parked"), screenshots: undefined, findings: FOUND_TRANSACTIONS };
    const saved = decision.served?.options.find(option => option.id === "saved");
    const check = decision.served?.options.find(option => option.id === "check-again");
    assert.ok(saved && check);
    const card = (pending: boolean) => createElement(TooltipProvider, null, createElement(LogDecisionBlock, {
      decision, onAnswer, command: pending ? { state: "pending" } : undefined,
    }));
    const root = await mount(card(false));
    assert.match(document.body.textContent, /Some matches need verification/u);
    const click = async (label: string) => {
      const button = Array.from(document.querySelectorAll("button")).find(item => item.textContent === label);
      assert.ok(button);
      await act(async () => button.click());
    };
    const radios = [...document.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    assert.deepEqual(radios.map(radio => radio.disabled), [false, true, true, true, true]);
    await act(async () => radios[0].click());
    const input = document.querySelector<HTMLInputElement>('input[placeholder="T00000000"]');
    assert.ok(input);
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
