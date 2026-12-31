// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { newestWorksheet } from "../../../../src/dashboard/surfaces/run-start/run-start-spreadsheets-model.js";
import { RunSpreadsheets } from "../../../../src/dashboard/surfaces/run-start/run-start-kit.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function openFound(worksheets: string[], requiredFields = ["Email"]) {
  const onPick = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(RunSpreadsheets, { busy: false, catalogError: null, onRefresh: () => undefined, reference: {
      requiredFields, sheets: [{ libraryId: "roster", name: "Roster", worksheets }], chosenSheetIds: [], several: false,
      worksheets: [], onPick, onWorksheets: () => undefined, onRemove: () => undefined } }));
  });
  const trigger = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("Add spreadsheet"));
  assert.ok(trigger);
  await act(async () => { trigger.click(); });
  const search = document.body.querySelector<HTMLInputElement>('input[aria-label="Find a spreadsheet"]');
  assert.ok(search);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "roster");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const item = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(node => node.textContent?.includes("Roster"));
  assert.ok(item);
  return { item, onPick, close: () => act(async () => { root.unmount(); host.remove(); }) };
}

it("selects a spreadsheet by its library identity", async () => {
  const { item, onPick, close } = await openFound(["People"]);
  expect(item.getAttribute("aria-disabled") ?? item.getAttribute("data-disabled")).toBeNull();
  await act(async () => { item.click(); });
  expect(onPick).toHaveBeenCalledWith("roster");
  await close();
});

it("disables a spreadsheet with no compatible worksheet", async () => {
  const { item, onPick, close } = await openFound([]);
  expect(item.getAttribute("aria-disabled") ?? item.getAttribute("data-disabled")).not.toBeNull();
  expect(item.textContent).toContain("No worksheet has Email");
  await act(async () => { item.click(); });
  expect(onPick).not.toHaveBeenCalled();
  await close();
});

it("keeps only the References heading and blocks the unavailable spreadsheet", async () => {
  const { item, onPick, close } = await openFound([], ["Employee ID", "Legal name", "Union code"]);
  const section = document.querySelector('[role="region"][aria-label="References"]');
  expect(section?.querySelector("h4")?.parentElement?.parentElement?.parentElement?.textContent).toBe("References");
  expect(item.textContent).toContain("No worksheet has all required fields");
  expect(item.closest('[role="group"]')?.getAttribute("aria-label")).toBe("Roster · Employee ID, Legal name, Union code");
  expect(item.getAttribute("aria-disabled") ?? item.getAttribute("data-disabled")).not.toBeNull();
  await act(async () => { item.click(); });
  expect(onPick).not.toHaveBeenCalled();
  await close();
});

it("lands a new spreadsheet on its last worksheet tab", () => {
  expect(newestWorksheet(["July 6", "Nov. 30"])).toBe("Nov. 30");
  expect(newestWorksheet([])).toBeUndefined();
});
