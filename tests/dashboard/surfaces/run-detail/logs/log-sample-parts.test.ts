// @vitest-environment jsdom
import assert from "node:assert/strict";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { LogHeaderCompact } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-header-compact.js";
import { RunMarks } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-sample-parts.js";

type Marks = ComponentProps<typeof RunMarks>;

function draw(marks: Partial<Marks>, compact = false): HTMLElement {
  const host = document.createElement("div");
  const element = createElement(RunMarks, { state: "loaded", evidence: [], refreshFailed: "Couldn't refresh logs", ...marks });
  host.innerHTML = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(LogHeaderCompact.Provider, { value: compact }, element)));
  return host;
}

describe("RunMarks", () => {
  it("shows nothing for a good read", () => {
    assert.equal(draw({}).innerHTML, "");
  });

  it("announces a failed refresh while the loaded logs stay", () => {
    assert.equal(draw({ state: "failed" }).querySelector('[role="alert"]')?.textContent, "Couldn't refresh logs");
  });

  it("leaves a failed first read to the panel body", () => {
    assert.equal(draw({ state: "failed", evidence: undefined }).innerHTML, "");
  });

  it("keeps the words of a compact mark for a screen reader and on hover", () => {
    const host = draw({ state: "failed" }, true);
    assert.equal(host.querySelector('[role="alert"]')?.textContent, "Couldn't refresh logs");
    assert.equal(host.querySelector("span[title]")?.getAttribute("title"), "Couldn't refresh logs");
  });

  it("names the evidence a loaded run lacks", () => {
    assert.equal(draw({ evidence: ["Captures unavailable"] }).textContent, "Captures unavailable");
  });

  it("offers the replay of an unconfirmed answer whose question is gone", () => {
    const host = draw({ command: { state: "uncertain", feedback: "Not confirmed yet.", replay: () => undefined } });
    assert.equal(host.querySelector('[role="status"]')?.textContent, "Not confirmed yet.Replay exact decision");
  });

  it("leaves a refusal whose question is gone to its toast", () => {
    assert.equal(draw({ command: { state: "refused", feedback: "Refused." } }).innerHTML, "");
  });
});
