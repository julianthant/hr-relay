// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { IconButton } from "../../../../../src/dashboard/ds/ui.js";
import { DeleteAccountControl } from "../../../../../src/dashboard/surfaces/settings/general/ui-settings-records-general-paths.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => { vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }); });
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; vi.unstubAllGlobals(); });

async function mount(node: ReturnType<typeof createElement>): Promise<void> {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(node));
}
const names = (row: Element | null | undefined) => [...(row?.querySelectorAll("a, button") ?? [])].map(control => control.getAttribute("aria-label") ?? control.textContent);
const triggers = () => [...(host?.querySelectorAll("button") ?? [])];

describe("Settings > Account erasure", () => {
  it("shows local data in one row with a quiet Erase icon", async () => {
    await mount(createElement("div", null,
      createElement(DeleteAccountControl, { presentation: { state: "ready", onConfirm: () => {} } }),
      createElement("span", { id: "reference" }, createElement(IconButton, { label: "Reference", size: "sm", icon: null }))));
    const section = host?.firstElementChild as HTMLElement;
    assert.equal(section.querySelector("h1, h2, h3, h4")?.textContent, "Local data");
    assert.match(section.textContent ?? "", /^Local dataRuns, history and settings$/u);
    const card = section.querySelector<HTMLElement>('[role="group"]') as HTMLElement;
    assert.equal(card.textContent, "Runs, history and settings");
    assert.deepEqual(names(card), ["Erase"]);
    const button = card.querySelector("button");
    assert.equal(button?.textContent, "");
    assert.equal(button?.getAttribute("data-hover-label"), "Erase");
    assert.equal(button?.getAttribute("aria-label"), "Erase");
    const description = document.getElementById(button?.getAttribute("aria-describedby") ?? "");
    assert.equal(description?.textContent, "Runs, history and settings");
    assert.equal(button?.className, host?.querySelector("#reference button")?.className);
  });

  it("shows only the disabled button when erasing is not available", async () => {
    await mount(createElement(DeleteAccountControl, { presentation: { state: "unavailable" } }));
    assert.equal(host?.querySelector('[role="group"]')?.textContent, "Runs, history and settings");
    assert.deepEqual(names(host?.querySelector('[role="group"]')), ["Erase"]);
    assert.equal(triggers()[0]?.disabled, true);
  });

  it("opens with Cancel focused and requires explicit confirmation of local erasure", async () => {
    const confirmed: string[] = [];
    await mount(createElement(DeleteAccountControl, { presentation: { state: "ready", onConfirm: () => { confirmed.push("confirmed"); } } }));
    await act(async () => triggers()[0]?.click());
    const dialog = document.body.querySelector('[role="dialog"]');
    assert.ok(dialog);
    assert.equal(dialog.querySelector("h1, h2, h3, h4")?.textContent, "Erase Relay data");
    const description = document.getElementById(dialog.getAttribute("aria-describedby") ?? "");
    assert.equal(description?.textContent, "This permanently erases your local runs, history, settings, saved UCSD credentials and Duo keys. You cannot undo this.");
    assert.equal(dialog.textContent?.match(/You cannot undo this\./gu)?.length, 1);
    assert.match(dialog.textContent ?? "", /Devices stay registered in Duo\./u);
    assert.doesNotMatch(dialog.textContent ?? "", /blank dashboard|Devices remain/u);
    assert.equal(document.activeElement?.textContent, "Cancel");
    assert.deepEqual(confirmed, []);
    await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    assert.equal(document.body.querySelector('[role="dialog"]') === null, true);
    await vi.waitFor(() => assert.equal(document.activeElement === triggers()[0], true, "Escape restores focus to Erase"));
    assert.deepEqual(confirmed, []);
    await act(async () => triggers()[0]?.click());
    const reopened = document.body.querySelector('[role="dialog"]');
    assert.ok(reopened);
    await act(async () => [...reopened.querySelectorAll("button")].find(item => item.textContent === "Erase")?.click());
    assert.deepEqual(confirmed, ["confirmed"]);
  });

  it("keeps the deleting and failure notes visible and the button off", async () => {
    await mount(createElement(DeleteAccountControl, { presentation: { state: "deleting" } }));
    assert.equal(triggers()[0]?.getAttribute("aria-busy"), "true");
    assert.equal(triggers()[0]?.getAttribute("aria-label"), "Erasing Relay data");
    assert.equal(triggers()[0]?.disabled, true);
    assert.match(host?.textContent ?? "", /Erasing Relay data…/u);
  });
});
