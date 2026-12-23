// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { IconButton, Tooltip, TooltipProvider } from "../../../../src/dashboard/ds/primitives/primitives-core.js";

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
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const draw = () => act(async () => root.render(createElement(TooltipProvider, null,
  createElement(IconButton, { label: "Settings", icon: null }),
  createElement(IconButton, { label: "Close", title: "", icon: null }))));

describe("the hover label", () => {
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
    await act(async () => { button("Settings").dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body })); });
    await wait(400);
    await move(button("Settings"), "mouse");
    await wait(480);
    assert.equal(label(), undefined);
    await wait(40);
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
