import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { UcpathFoundTransactions } from "../../../../../src/dashboard/surfaces/run-detail/logs/ucpath-found-transactions.js";

describe("Found UCPath transactions", () => {
  it.each([[false, true], [true, false]])("does not read an empty unproved list as none or as unchecked (complete %s, authoritative %s)", (complete, authoritative) => {
    const markup = renderToStaticMarkup(createElement(UcpathFoundTransactions, {
      attemptLabel: "Attempt 1", presentation: { state: "found", complete, authoritative, rows: [] },
    }));
    assert.match(markup, /None found so far\. This does not mean there are none\./u);
    assert.doesNotMatch(markup, /Not checked yet|No matching transactions/u);
  });
});
