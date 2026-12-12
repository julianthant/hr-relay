// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { SpreadsheetRow } from "../../../../src/dashboard/surfaces/run-start/run-spreadsheet-picker.js";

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
