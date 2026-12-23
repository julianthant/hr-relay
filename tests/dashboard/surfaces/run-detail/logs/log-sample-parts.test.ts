// @vitest-environment jsdom
import assert from "node:assert/strict";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { RunNotices } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-sample-parts.js";

function draw(notices: ComponentProps<typeof RunNotices>): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(RunNotices, notices)));
  return host;
}

describe("RunNotices", () => {
  it("takes no room after a good read", () => {
    const host = draw({ evidence: [] });
    assert.equal(host.textContent, "");
    assert.match(host.firstElementChild?.className ?? "", /\bempty:hidden\b/u);
  });

  it("announces a failed refresh while the loaded logs stay", () => {
    assert.equal(draw({ refreshFailed: true }).querySelector('[role="alert"]')?.textContent, "Couldn't refresh logs");
  });

  it("says missing evidence in words, without announcing it again", () => {
    const host = draw({ evidence: ["Decision details unavailable"] });
    assert.equal(host.textContent, "Decision details unavailable");
    assert.equal(host.querySelectorAll('[role="alert"], [role="status"]').length, 0);
  });

  it.each([["out-of-view", false], ["in-view", true]] as const)("keeps the line of an unconfirmed answer whose question is %s", (answerMark, hidden) => {
    const mark = draw({ answerMark }).firstElementChild?.firstElementChild;
    assert.equal(mark?.textContent, "Not confirmed");
    assert.equal(mark?.classList.contains("invisible"), hidden);
    assert.equal(mark?.classList.contains("order-last"), hidden);
  });

  it("says an unconfirmed answer before the failed refresh and the missing evidence", () => {
    const host = draw({ refreshFailed: true, evidence: ["Decision details unavailable"], answerMark: "out-of-view" });
    assert.deepEqual([...host.firstElementChild?.children ?? []].map(notice => notice.textContent),
      ["Not confirmed", "Couldn't refresh logs", "Decision details unavailable"]);
  });

  it("offers the replay of an unconfirmed answer whose question is gone", () => {
    const host = draw({ command: { state: "uncertain", feedback: "Not confirmed yet.", replay: () => undefined } });
    assert.equal(host.querySelector('[role="status"]')?.textContent, "Not confirmed yet.Replay exact decision");
  });

  it("leaves a refusal whose question is gone to its toast", () => {
    assert.equal(draw({ command: { state: "refused", feedback: "Refused." } }).textContent, "");
  });
});
