// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { LogPanel, type LogPanelBody } from "../../../../../src/dashboard/surfaces/run-detail/log-panel.js";
import type { LogStep } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";

const time = "09:10:00";
const steps: readonly LogStep[] = [{ id: "check", title: "Check the person", time, entries: [
  { kind: "note", id: "first", time, message: "Read the identity" },
  { kind: "note", id: "second", time, message: "Compared the identity" },
] }];

let host: HTMLElement;
let root: Root;
const show = (body?: LogPanelBody) => act(async () => root.render(
  createElement(TooltipProvider, null, createElement(LogPanel, { title: "Alex Morgan", steps, timeline: [], body })),
));
const icon = () => host.querySelector<HTMLButtonElement>('button[aria-label="Search logs"]');
const field = () => host.querySelector<HTMLInputElement>('input[aria-label="Search logs"]');
const status = () => host.querySelector('[role="search"] [role="status"]')?.textContent;

async function press(name: string) {
  const control = host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
  assert.ok(control);
  await act(async () => control.click());
}

async function type(value: string) {
  const input = field();
  assert.ok(input);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.scrollTo = () => undefined;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("the log search field", () => {
  it("clears, closes and returns focus to the search icon with one Escape from the field", async () => {
    await show();
    const opener = icon();
    assert.equal(opener?.getAttribute("aria-expanded"), "false");
    await press("Search logs");
    assert.equal(icon() === opener, true, "the search icon stays in the header");
    assert.equal(opener?.getAttribute("aria-expanded"), "true");
    const input = field();
    assert.ok(input);
    assert.equal(document.activeElement === input, true);
    await type("identity");
    assert.equal(status(), "1 of 2");
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    assert.equal(field() === null, true, "the same Escape closes the search");
    assert.equal(opener?.getAttribute("aria-expanded"), "false");
    assert.equal(document.activeElement === opener, true, "focus returns to the search icon");
    await press("Search logs");
    assert.equal(field()?.value, "", "the same Escape cleared the query");
  });

  it.each(["Search logs", "Close search"])("closes from %s, clears the query and keeps focus on the search icon", async name => {
    await show();
    const opener = icon();
    await press("Search logs");
    await type("identity");
    await press(name);
    assert.equal(field() === null, true);
    assert.equal(document.activeElement === opener, true);
    await press("Search logs");
    assert.equal(field()?.value, "");
  });

  it("moves with the next and previous buttons and blocks the open field while the logs are covered", async () => {
    await show();
    await press("Search logs");
    await type("identity");
    await press("Next match");
    assert.equal(status(), "2 of 2");
    await press("Previous match");
    assert.equal(status(), "1 of 2");
    await show({ cover: "Could not load logs" });
    assert.equal(icon()?.disabled, true);
    assert.equal(field()?.disabled, true);
    assert.equal(field()?.value, "identity");
    assert.equal(status(), undefined);
    await show();
    assert.equal(field()?.disabled, false);
    assert.equal(status(), "1 of 2");
  });
});
