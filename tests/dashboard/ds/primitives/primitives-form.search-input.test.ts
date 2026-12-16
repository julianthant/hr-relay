// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { SearchInput } from "../../../../src/dashboard/ds/primitives/primitives-text-input.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

it.each(["Enter", " "])("clears a search once and returns focus to its input with %j", async key => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onClear = vi.fn();
  try {
    await act(async () => root.render(createElement(SearchInput, { "aria-label": "Find", defaultValue: "sample", onClear })));
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="Clear search"]')!;
    const input = host.querySelector("input")!;
    assert.equal(input.value, "sample");
    await act(async () => {
      button.focus();
      button.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      document.activeElement?.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true }));
    });
    assert.equal(onClear.mock.calls.length, 1);
    assert.equal(input.value, "");
    assert.equal(document.activeElement === input, true);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
