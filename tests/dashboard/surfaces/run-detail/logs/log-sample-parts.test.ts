// @vitest-environment jsdom
import assert from "node:assert/strict";
import { createElement, type ComponentProps, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { LogNotices, LogsNotLoaded, RunNotices } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-sample-parts.js";

function draw(notice: ReactElement): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(createElement(TooltipProvider, null, notice));
  return host;
}
const header = (notices: ComponentProps<typeof RunNotices>) => draw(createElement(RunNotices, notices));
const row = (notices: ComponentProps<typeof LogNotices>) => draw(createElement(LogNotices, notices));
const replay = () => undefined;

describe("RunNotices", () => {
  it("takes no room after a good read", () => {
    const host = header({ evidence: [] });
    assert.equal(host.textContent, "");
    assert.match(host.firstElementChild?.className ?? "", /\bempty:hidden\b/u);
  });

  it("says missing evidence in words, without announcing it again", () => {
    const host = header({ evidence: ["Decision details unavailable"] });
    assert.equal(host.textContent, "Decision details unavailable");
    assert.equal(host.querySelectorAll('[role="alert"], [role="status"]').length, 0);
  });

  it("leaves a refusal whose question is gone to its toast", () => {
    assert.equal(header({ command: { state: "refused", feedback: "Refused." } }).textContent, "");
  });
});

describe("LogNotices", () => {
  it("draws no row when there is nothing to say", () => {
    assert.equal(row({}).childElementCount, 0);
  });

  it("announces logs that did not load in four words under an icon, without a button", () => {
    const host = draw(createElement(LogsNotLoaded));
    const alert = host.querySelector('[role="alert"]');
    assert.equal(alert?.textContent, "Could not load logs");
    assert.equal(alert?.querySelectorAll("svg").length, 1);
    assert.equal(host.querySelectorAll("button").length, 0);
  });

  it("offers the replay of an unconfirmed answer", () => {
    const host = row({ unconfirmed: { replay } });
    assert.equal(host.querySelector('[role="status"]')?.textContent, "Answer not confirmed yet");
    assert.deepEqual([...host.querySelectorAll("button")].map(button => [button.getAttribute("aria-label"), button.dataset.hoverLabel]), [["Send the same answer again", "Send the same answer again"]]);
  });

  it("says an answer that cannot be replayed without a button", () => {
    const host = row({ unconfirmed: {} });
    assert.equal(host.textContent, "Answer not confirmed yet");
    assert.equal(host.querySelectorAll("button").length, 0);
  });

  it("says Pending without a button while a replay is being sent", () => {
    const host = row({ unconfirmed: { replaying: true } });
    assert.equal(host.textContent, "Pending");
    assert.equal(host.querySelectorAll("button").length, 0);
  });
});
