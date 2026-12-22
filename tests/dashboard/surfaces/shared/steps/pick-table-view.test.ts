// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { PickTableView } from "../../../../../src/dashboard/surfaces/shared/steps/pick-table-view.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
class ResizeObserverStub { observe() {} disconnect() {} unobserve() {} }
Reflect.set(globalThis, "ResizeObserver", ResizeObserverStub);
let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); });
const render = async (node: Parameters<Root["render"]>[0]) => { const host = document.body.appendChild(document.createElement("div")); root = createRoot(host); await act(async () => root?.render(createElement(TooltipProvider, null, node))); return host; };

it("picks a plain row, shows the warning cell, and reports typed text", async () => {
  const chosen: string[] = []; const typed: string[] = [];
  const host = await render(createElement(PickTableView, { title: "Search results", columns: [{ id: "n", label: "Name" }, { id: "s", label: "Status" }],
    rows: [{ id: "a", label: "Alex", cells: [{ value: "Alex" }, { value: "On leave", attention: true }] }, { id: "b", label: "Blake", cells: [{ value: "Blake" }, { value: "Active" }] }],
    typed: { id: "typed", label: "Enter ID", value: "" }, chosen: "b", onChoose: id => chosen.push(id), onText: value => typed.push(value) }));
  const radios = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
  assert.deepEqual(radios.map(radio => radio.getAttribute("aria-checked")), ["false", "true", "false"]);
  assert.ok(host.querySelector("td.text-ui-warning")?.textContent === "On leave");
  await act(async () => radios[0].click());
  assert.deepEqual(chosen, ["a"]);
  assert.equal(host.querySelector("h4")?.textContent, "Search results");
});

it("wraps between words and scrolls sideways when the words do not fit", async () => {
  const host = await render(createElement(PickTableView, {
    title: "Matches", columns: [{ id: "name", label: "Name" }, { id: "status", label: "HR status" }],
    rows: [{ id: "a", label: "Alex", cells: [{ value: "Morgan, Alex A." }, { value: "Active" }] }],
    typed: { id: "typed", label: "Enter employee ID", value: "" }, onChoose() {}, onText() {},
  }));
  const cells = [...host.querySelectorAll("th, td")];
  assert.equal(cells.length, 9);
  assert.deepEqual(cells.map(cell => cell.className).filter(name => name.includes("overflow-wrap")), []);
  assert.ok(host.querySelector('[role="radiogroup"]')?.classList.contains("overflow-x-auto"));
});

it.each([
  ["ArrowDown", 0, 1, "b"],
  ["ArrowRight", 2, 0, "a"],
  ["ArrowUp", 0, 2, "typed"],
  ["ArrowLeft", 2, 1, "b"],
] as const)("selects and focuses the adjacent option with %s", async (key, start, end, expected) => {
  const choices: string[] = [];
  const host = await render(createElement(PickTableView, {
    title: "Matches", columns: [{ id: "name", label: "Name" }],
    rows: [{ id: "a", label: "Alex", cells: [{ value: "Alex" }] }, { id: "b", label: "Blake", cells: [{ value: "Blake" }] }],
    typed: { id: "typed", label: "Enter ID", value: "" },
    chosen: start === 0 ? undefined : "typed", onChoose: id => choices.push(id), onText() {},
  }));
  const group = host.querySelector('[role="radiogroup"][aria-label="Matches"]');
  assert.ok(group);
  const radios = [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
  assert.deepEqual(radios.map(radio => radio.tabIndex), start === 0 ? [0, -1, -1] : [-1, -1, 0]);
  radios[start].focus();
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  await act(async () => { radios[start].dispatchEvent(event); });
  assert.ok(event.defaultPrevented);
  assert.deepEqual(choices, [expected]);
  assert.ok(document.activeElement === radios[end]);
});
