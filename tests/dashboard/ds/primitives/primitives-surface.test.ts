// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { TakeoverFrame } from "../../../../src/dashboard/ds/primitives/primitives-surface.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

it.each([
  { animateFrame: true, autoFocus: false },
  { animateFrame: false, autoFocus: false },
  { animateFrame: true, autoFocus: true },
  { animateFrame: false, autoFocus: true },
])("enters without scheduling a frame with %o", async ({ animateFrame, autoFocus }) => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const request = vi.spyOn(window, "requestAnimationFrame");
  try {
    await act(async () => root.render(createElement(TakeoverFrame, {
      label: "Settings",
      animateFrame,
      children: createElement("button", { autoFocus }, "Back"),
    })));
    assert.equal(request.mock.calls.length, 0);
    const frame = host.querySelector("section");
    assert.ok(frame);
    assert.equal(frame.classList.contains("ds-motion-enter"), animateFrame);
    assert.equal(frame.classList.contains("starting:opacity-0"), animateFrame);
    assert.equal(document.activeElement === (autoFocus ? frame.querySelector("button") : frame), true);
  } finally {
    request.mockRestore();
    await act(async () => root.unmount());
    host.remove();
  }
});
