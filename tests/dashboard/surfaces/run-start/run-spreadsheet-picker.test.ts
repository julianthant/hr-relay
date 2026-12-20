// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { SpreadsheetPicker, SpreadsheetRow } from "../../../../src/dashboard/surfaces/run-start/run-spreadsheet-picker.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.innerHTML = ""; vi.unstubAllGlobals(); });

it("shows the spreadsheet name and keeps worksheet selection and removal available", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  const onWorksheets = vi.fn();
  const onRemove = vi.fn();
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(SpreadsheetRow, {
    name: "Roster",
    sheets: { worksheets: [{ sheetId: "first", sheetName: "First" }, { sheetId: "last", sheetName: "Last" }],
      picked: ["first"], mode: "one", ready: true, onChange: onWorksheets }, busy: false, onRemove }))));
  assert.match(host.textContent ?? "", /Roster/u);
  assert.ok(host.querySelector('button[aria-label="Roster version"]') === null);
  const worksheet = host.querySelector<HTMLButtonElement>('button[aria-label="Roster worksheet, First"]');
  assert.ok(worksheet);
  await act(async () => worksheet.click());
  const last = [...document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(item => item.textContent?.trim() === "Last");
  assert.ok(last);
  await act(async () => last.click());
  assert.deepEqual(onWorksheets.mock.calls, [[["last"]]]);
  const remove = host.querySelector<HTMLButtonElement>('button[aria-label="Remove Roster"]');
  assert.ok(remove);
  await act(async () => remove.click());
  assert.equal(onRemove.mock.calls.length, 1);
});

async function menuKey(target: HTMLElement, key: string) {
  await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
}

it.each([false, true])("visits disabled spreadsheet explanations before returning to search (all disabled: %s)", async allDisabled => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const onPick = vi.fn();
  await act(async () => root?.render(createElement(SpreadsheetPicker, { label: "Add spreadsheet", busy: false, onPick,
    options: [{ libraryId: "unavailable", name: "A unavailable", pinned: true, disabled: true, description: "Cannot use this workbook" },
      { libraryId: "second", name: "B roster", pinned: true, disabled: allDisabled }] })));
  await act(async () => host.querySelector("button")?.click());
  const items = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  const search = document.body.querySelector<HTMLInputElement>('input[aria-label="Find a spreadsheet"]');
  assert.ok(search);
  assert.equal(items.length, 2);
  await act(async () => items[1].focus());
  await menuKey(items[1], "ArrowUp");
  assert.equal(document.activeElement?.textContent?.trim(), items[0].textContent?.trim());
  await menuKey(items[0], "ArrowUp");
  assert.equal(document.activeElement?.getAttribute("aria-label"), search.getAttribute("aria-label"));
  assert.equal(onPick.mock.calls.length, 0);
});

it("returns from a disabled first worksheet to search without changing the selection", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const onChange = vi.fn();
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(SpreadsheetRow, {
    name: "Roster", busy: false, onRemove: vi.fn(), sheets: { mode: "many", max: 1, ready: true, picked: ["first"], onChange,
      worksheets: [{ sheetId: "first", sheetName: "First" }, { sheetId: "last", sheetName: "Last" }] } }))));
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Roster worksheets, First"]')?.click());
  const items = [...document.body.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')];
  const search = document.body.querySelector<HTMLInputElement>('input[aria-label="Find a worksheet"]');
  assert.ok(search);
  assert.equal(items.length, 2);
  assert.equal(items[0].getAttribute("aria-disabled"), "true");
  await act(async () => items[1].focus());
  await menuKey(items[1], "ArrowUp");
  assert.equal(document.activeElement?.textContent?.trim(), items[0].textContent?.trim());
  await menuKey(items[0], "ArrowUp");
  assert.equal(document.activeElement?.getAttribute("aria-label"), search.getAttribute("aria-label"));
  assert.equal(onChange.mock.calls.length, 0);
});

it.each(["one", "many"] as const)("dismisses populated worksheet search after one Escape (%s)", async mode => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const onChange = vi.fn();
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(SpreadsheetRow, {
    name: "Roster", busy: false, onRemove: vi.fn(), sheets: { mode, ready: true, picked: ["first"], onChange,
      worksheets: [{ sheetId: "first", sheetName: "First" }, { sheetId: "last", sheetName: "Last" }] } }))));
  const trigger = host.querySelector<HTMLButtonElement>('button[aria-label^="Roster worksheet"]');
  assert.ok(trigger);
  await act(async () => trigger.click());
  const search = document.body.querySelector<HTMLInputElement>('input[aria-label="Find a worksheet"]');
  assert.ok(search);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "Last");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  assert.equal(search.value, "Last");
  assert.equal(document.body.querySelectorAll('[role="menuitemcheckbox"], [role="menuitemradio"]').length, 1);
  await menuKey(search, "Escape");
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(onChange.mock.calls.length, 0);
  await act(async () => trigger.click());
  assert.equal(document.body.querySelector<HTMLInputElement>('input[aria-label="Find a worksheet"]')?.value, "");
  assert.equal(document.body.querySelector('[aria-checked="true"]')?.textContent?.trim(), "First");
});
