// @vitest-environment jsdom
import assert from "node:assert/strict";
import { createElement, type ComponentProps, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { RunMarks, RunNote } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-sample-parts.js";
import { spokenText } from "../../../../support/helpers/dashboard/spoken-text.js";

type Marks = ComponentProps<typeof RunMarks>;

function render(element: ReactNode): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(createElement(TooltipProvider, null, element));
  return host;
}

const draw = (marks: Partial<Marks>) => render(createElement(RunMarks, { state: "loaded", evidence: [], ...marks }));

describe("RunMarks", () => {
  it("keeps an empty slot for the refresh mark after a good read", () => {
    const host = draw({});
    assert.equal(spokenText(host), "");
    assert.equal(host.querySelectorAll("[data-logs-stale]").length, 1);
  });

  it("names the refresh once", () => {
    assert.equal(spokenText(draw({ state: "loading" })), "Refreshing");
  });

  it("announces a failed refresh while the loaded logs stay", () => {
    assert.equal(draw({ state: "failed" }).querySelector('[role="alert"]')?.textContent, "Couldn't refresh logs");
  });

  it("leaves a failed first read to the panel body", () => {
    assert.equal(draw({ state: "failed", evidence: undefined }).innerHTML, "");
  });

  it.each(["loaded", "loading", "failed"] as const)("keeps missing evidence in reach of the keyboard, without an alert, while %s", state => {
    const mark = draw({ state, evidence: ["Captures unavailable"] }).querySelector('[tabindex="0"]');
    assert.equal(mark?.textContent, "Captures unavailable");
    assert.equal(mark?.closest('[role="alert"], [role="status"]') === null, true);
  });

  it("marks an unconfirmed answer whose question is out of view", () => {
    assert.equal(draw({ answerUnseen: true }).textContent, "Not confirmed");
  });
});

describe("RunNote", () => {
  it("offers the replay of an unconfirmed answer whose question is gone", () => {
    const host = render(createElement(RunNote, { command: { state: "uncertain", feedback: "Not confirmed yet.", replay: () => undefined } }));
    assert.equal(host.querySelector('[role="status"]')?.textContent, "Not confirmed yet.Replay exact decision");
  });

  it("leaves a refusal whose question is gone to its toast", () => {
    assert.equal(render(createElement(RunNote, { command: { state: "refused", feedback: "Refused." } })).innerHTML, "");
  });
});
