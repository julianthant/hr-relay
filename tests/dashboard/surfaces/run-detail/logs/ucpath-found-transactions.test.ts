// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, vi } from "vitest";
import { UcpathFoundTransactions } from "../../../../../src/dashboard/surfaces/run-detail/logs/ucpath-found-transactions.js";
import { FOUND_TRANSACTIONS } from "../../../../support/fixtures/dashboard/run-panel-story-fixtures.js";
import { mountRunWiring } from "../../../../support/helpers/dashboard/run-wiring-harness.js";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";

const mount = mountRunWiring();

describe("Found UCPath transactions", () => {
  it("distinguishes a general check from confirming a saved transaction by number", async () => {
    const onDecision = vi.fn();
    await mount(createElement(TooltipProvider, null, createElement(UcpathFoundTransactions, {
      attemptLabel: "Attempt 1", presentation: FOUND_TRANSACTIONS, onDecision,
    })));
    assert.match(document.body.textContent, /Some matches need verification/u);
    const click = async (label: string) => {
      const button = Array.from(document.querySelectorAll("button")).find(item => item.textContent === label);
      assert.ok(button);
      await act(async () => button.click());
    };
    await click("Check again");
    const input = document.querySelector<HTMLInputElement>('[aria-label="Exact transaction number"]');
    assert.ok(input);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, " T009000002 ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Confirm saved write");
    assert.deepEqual(onDecision.mock.calls, [[{ kind: "check-again" }], [{ kind: "check-again", transactionNumber: "T009000002" }]]);
  });

  it("shows a single failed read beside the lookup and keeps resubmission off", () => {
    const markup = renderToStaticMarkup(createElement(UcpathFoundTransactions, {
      attemptLabel: "Attempt 2", presentation: { state: "unavailable" },
    }));
    assert.match(markup, /Could not confirm submission/u);
    assert.match(markup, /Attempt 2 · Relay won’t resubmit/u);
    assert.equal(markup.match(/Check again/gu)?.length, 1);
  });

  it.each([[false, true], [true, false]])("does not read an empty unproved list as none or as unchecked (complete %s, authoritative %s)", (complete, authoritative) => {
    const markup = renderToStaticMarkup(createElement(UcpathFoundTransactions, {
      attemptLabel: "Attempt 1", presentation: { state: "found", complete, authoritative, rows: [] },
    }));
    assert.match(markup, /No matches confirmed yet/u);
    assert.doesNotMatch(markup, /<table/u);
    assert.match(markup, /Attempt 1 · Relay won’t resubmit/u);
    assert.doesNotMatch(markup, /Not checked yet|No matching transactions/u);
  });
});
