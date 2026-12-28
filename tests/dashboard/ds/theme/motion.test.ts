import { createPersonPreferences } from "../../../../src/dashboard/state/person-preferences-model.js";
import { PersonPreferencesContext } from "../../../../src/dashboard/lib/person-preferences.js";
// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { useHubMotion } from "../../../../src/dashboard/ds/theme/motion.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
it("synchronizes person-scoped consumers and ignores origin-wide motion preferences", async () => {
  localStorage.clear();
  localStorage.setItem("relay.animations", "off");
  const preferences = createPersonPreferences("preview");
  const values: ReturnType<typeof useHubMotion>[] = [];
  function Probe({ index }: { index: number }) { values[index] = useHubMotion(); return null; }
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(PersonPreferencesContext.Provider, { value: preferences, children: createElement("div", null, createElement(Probe, { index: 0 }), createElement(Probe, { index: 1 })) })));
    assert.equal(values[0]?.enabled, true);
    const button = document.createElement("button"); host.append(button); button.focus();
    button.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    assert.equal(document.activeElement === button, false);
    assert.equal(document.documentElement.dataset.hubInput, "pointer");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    assert.equal(document.documentElement.dataset.hubInput, "keyboard");
    await act(async () => values[0].change(false));
    assert.equal(document.documentElement.dataset.motion, "off");
    assert.equal(values[1]?.enabled, false);
    assert.equal(localStorage.getItem("relay.animations"), "off");
    await act(async () => root.render(createElement(PersonPreferencesContext.Provider, { value: preferences, children: createElement(Probe, { index: 2 }) })));
    assert.equal(values[2]?.enabled, false);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("Denied", "SecurityError"); });
    await act(async () => values[2].change(true));
    assert.equal(document.documentElement.dataset.motion, "on");
    assert.equal(values[2]?.problem, undefined);
    assert.equal(localStorage.getItem("relay.animations"), "off");
  } finally { vi.restoreAllMocks(); await act(async () => root.unmount()); host.remove(); localStorage.clear(); }
});

it("shares one capture pair across Appearance visits until the last motion consumer leaves", async () => {
  const preferences = createPersonPreferences("preview");
  function Consumer() {
    useHubMotion(preferences);
    return null;
  }
  const host = document.createElement("div");
  const button = document.createElement("button");
  const other = document.createElement("button");
  document.body.append(host, button, other);
  const root = createRoot(host);
  const added = vi.spyOn(document, "addEventListener");
  const removed = vi.spyOn(document, "removeEventListener");
  const render = async (...keys: string[]) => {
    await act(async () => root.render(keys.map(key => createElement(Consumer, { key }))));
  };
  const check = (starts: number, stops: number) => {
    for (const event of ["pointerdown", "keydown"]) {
      const registrations = added.mock.calls.filter(([name, , capture]) => name === event && capture === true);
      assert.equal(registrations.length, starts);
      assert.equal(removed.mock.calls.filter(([name, listener, capture]) =>
        name === event && capture === true && registrations.some(([, original]) => listener === original)).length, stops);
    }
  };
  const pointer = () => button.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  const keyboard = () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
  const html = document.documentElement;
  try {
    await render("app");
    check(1, 0);
    for (const enabled of [false, true]) {
      await render("app", "appearance");
      await act(async () => { await preferences.change({ "preferences.animations": { set: enabled } }); });
      check(1, 0);
      assert.equal(html.dataset.motion, enabled ? "on" : "off");
      button.setAttribute("aria-busy", "true");
      button.setAttribute("aria-disabled", "true");
      button.focus();
      pointer();
      assert.ok(document.activeElement === button);
      assert.equal(html.dataset.hubInput, "pointer");
      button.removeAttribute("aria-busy");
      pointer();
      assert.ok(document.activeElement !== button);
      button.removeAttribute("aria-disabled");
      other.focus();
      pointer();
      assert.ok(document.activeElement === other);
      await render("app");
      check(1, 0);
      keyboard();
      assert.equal(html.dataset.hubInput, "keyboard");
      assert.ok(document.activeElement === other);
    }
    await render("app", "appearance");
    await render("appearance");
    check(1, 0);
    button.focus();
    pointer();
    assert.ok(document.activeElement !== button);
    await render();
    check(1, 1);
    keyboard();
    assert.equal(html.dataset.hubInput, "pointer");
    button.focus();
    pointer();
    assert.ok(document.activeElement === button);
    await render("standalone");
    check(2, 1);
    keyboard();
    assert.equal(html.dataset.hubInput, "keyboard");
    await render();
    check(2, 2);
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    host.remove();
    button.remove();
    other.remove();
  }
});
