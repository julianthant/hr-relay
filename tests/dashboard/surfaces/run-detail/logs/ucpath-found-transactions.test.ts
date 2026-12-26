import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { UcpathFoundTransactions } from "../../../../../src/dashboard/surfaces/run-detail/logs/ucpath-found-transactions.js";

describe("Found UCPath transactions", () => {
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
