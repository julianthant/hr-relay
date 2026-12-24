// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { IconButton, Tooltip, TooltipProvider } from "../../../../src/dashboard/ds/primitives/primitives-core.js";
import { focusOpened } from "../../../../src/dashboard/lib/opened-focus.js";

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const label = () => document.querySelector('[role="tooltip"]')?.textContent;
const button = (name: string) => {
  const found = host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
  assert.ok(found);
  return found;
};
const move = (target: Element, pointerType: string) => act(async () => {
  const event = new MouseEvent("pointermove", { bubbles: true });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  target.dispatchEvent(event);
});
const leave = (target: Element) => act(async () => { target.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body })); });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const draw = () => act(async () => root.render(createElement(TooltipProvider, null,
  createElement(IconButton, { label: "Settings", icon: null }),
  createElement(IconButton, { label: "Close", title: "", icon: null }))));

const drawAssistant = (forcedShut: boolean) => act(async () => root.render(createElement(Tooltip, { content: "Assistant", ...(forcedShut ? { open: false } : {}),
  children: createElement("button", { type: "button", "aria-label": "Assistant" }) })));

describe("the hover label", () => {
  it("stays away after a hover while it was forced shut", async () => {
    await drawAssistant(true);
    await move(button("Assistant"), "mouse");
    await wait(520);
    await leave(button("Assistant"));
    await drawAssistant(false);
    await wait(1_000);
    assert.equal(label(), undefined);
  });

  it("does not come back when it was open before it was forced shut", async () => {
    await drawAssistant(false);
    await move(button("Assistant"), "mouse");
    await wait(520);
    assert.equal(label(), "Assistant");
    await drawAssistant(true);
    assert.equal(label(), undefined);
    await leave(button("Assistant"));
    await drawAssistant(false);
    await wait(1_000);
    assert.equal(label(), undefined);
  });

  it.each([undefined, ""])("adds nothing to a control without words to show: %j", async content => {
    await act(async () => root.render(createElement(Tooltip, { content, children: createElement("p", null, "Plain") })));
    assert.equal(host.innerHTML, "<p>Plain</p>");
  });

  it("opens half a second after the pointer rests and closes on any key", async () => {
    await draw();
    await move(button("Settings"), "mouse");
    await wait(480);
    assert.equal(label(), undefined);
    await wait(40);
    assert.equal(label(), "Settings");
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift" })); });
    assert.equal(label(), undefined);
  });

  it("waits the full delay again some time after a key closed the last label", async () => {
    await draw();
    await move(button("Settings"), "mouse");
    await wait(520);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift" })); });
    await leave(button("Settings"));
    await wait(400);
    await move(button("Settings"), "mouse");
    await wait(480);
    assert.equal(label(), undefined);
    await wait(40);
    assert.equal(label(), "Settings");
  });

  it("stays away while opening a surface puts the focus on a control, so the first Escape closes the surface", async () => {
    await draw();
    await act(async () => focusOpened(button("Settings")));
    assert.ok(document.activeElement === button("Settings"));
    assert.equal(label(), undefined);
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => { button("Settings").dispatchEvent(escape); });
    assert.equal(escape.defaultPrevented, false);
    await act(async () => button("Settings").blur());
    await act(async () => button("Settings").focus());
    assert.equal(label(), "Settings");
  });

  it("stays away for touch", async () => {
    await draw();
    await move(button("Settings"), "touch");
    await wait(1_000);
    assert.equal(label(), undefined);
  });

  it("keeps the accessible name and sets no native title, with or without a label", async () => {
    await draw();
    assert.equal(button("Settings").hasAttribute("title"), false);
    assert.equal(button("Settings").dataset.hoverLabel, "Settings");
    assert.equal(button("Close").hasAttribute("title"), false);
    assert.equal(button("Close").dataset.hoverLabel, undefined);
  });

  it.each([[200, "The whole name"], [40, undefined]])("shows a cut-off text only while it is cut off: %i px of text in 100", async (width, shown) => {
    await act(async () => root.render(createElement(Tooltip, { content: "The whole name", whenCut: true,
      children: createElement("p", { style: { overflowX: "hidden" } }, "The whole name") })));
    const text = host.querySelector("p");
    assert.ok(text);
    Object.defineProperty(text, "clientWidth", { value: 100 });
    Object.defineProperty(text, "scrollWidth", { value: Math.max(100, width) });
    await move(text, "mouse");
    await wait(520);
    assert.equal(label(), shown);
  });
});
