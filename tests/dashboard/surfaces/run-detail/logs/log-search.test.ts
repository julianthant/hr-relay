// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, it } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import type { LogTools } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed.js";
import { LogSearch } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-search.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

function Harness({ opened }: { opened: boolean[] }) {
  const [query, setQuery] = useState("");
  const tools: LogTools = { query, setQuery, position: 1, total: 2, step: () => undefined, copyState: "idle", canCopy: false, copy: () => undefined, download: () => undefined };
  return createElement(LogSearch, { tools, onOpenChange: next => opened.push(next) });
}

describe("the log search field", () => {
  it("clears, closes and returns focus to the search icon with one Escape from the field", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const opened: boolean[] = [];
    await act(async () => root?.render(createElement(TooltipProvider, null, createElement(Harness, { opened }))));
    const icon = () => host.querySelector<HTMLButtonElement>('button[aria-label="Search logs"]');
    const field = () => host.querySelector<HTMLInputElement>('input[aria-label="Search logs"]');
    const open = icon();
    assert.ok(open);
    await act(async () => open.click());
    const input = field();
    assert.ok(input);
    assert.equal(document.activeElement === input, true);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "identity");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.match(host.textContent ?? "", /1 of 2/u);
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    assert.equal(field() === null, true, "the same Escape closes the search");
    assert.deepEqual(opened, [true, false]);
    assert.equal(document.activeElement === icon(), true, "focus returns to the search icon");
    const reopen = icon();
    assert.ok(reopen);
    await act(async () => reopen.click());
    assert.equal(field()?.value, "", "the same Escape cleared the query");
  });
});
