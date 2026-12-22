// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, StrictMode, useRef, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { useSettingsSearchArrival } from "../../../../../src/dashboard/surfaces/settings/navigation/settings-search-target-model.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.spyOn(Element.prototype, "getClientRects").mockReturnValue(Object.assign([document.body.getBoundingClientRect()], { item: () => null }));
  Element.prototype.scrollIntoView = () => undefined;
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

function Account({ duoReturnFocus }: { duoReturnFocus: RefObject<boolean> }) {
  const content = useRef<HTMLDivElement>(null);
  useSettingsSearchArrival(content, { target: "security.duo", visit: 1, section: "account", hold: true, duoReturnFocus });
  return createElement("div", { className: "settings-takeover", tabIndex: -1 },
    createElement("div", { ref: content }, createElement("div", { "data-settings-path": "security.duo" }, createElement("button", null, "Set up Duo"))));
}

async function returnFromDuo(strict: boolean, returned = true) {
  const mounted = createRoot(document.body.appendChild(document.createElement("div")));
  root = mounted;
  const duoReturnFocus = { current: returned };
  const page = createElement(Account, { duoReturnFocus });
  await act(async () => mounted.render(strict ? createElement(StrictMode, null, page) : page));
  await act(async () => { for (let frame = 0; frame < 3; frame += 1) await new Promise(resolve => requestAnimationFrame(resolve)); });
  return duoReturnFocus;
}

it.each([false, true])("keeps focus the operator moved before a Duo return, strict = %s", async strict => {
  const chosen = document.body.appendChild(document.createElement("button"));
  chosen.focus();
  const duoReturnFocus = await returnFromDuo(strict);
  assert.equal(document.activeElement === chosen, true);
  assert.equal(duoReturnFocus.current, false);
});

it.each([false, true])("lands a Duo return on the setting and a first visit on its control, strict = %s", async strict => {
  await returnFromDuo(strict);
  assert.equal(document.activeElement?.getAttribute("data-settings-path"), "security.duo");
  await act(async () => root?.unmount());
  await returnFromDuo(strict, false);
  assert.equal(document.activeElement?.textContent, "Set up Duo");
  assert.equal(document.activeElement?.tagName, "BUTTON");
});
