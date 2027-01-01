// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { QueueHeader, type QueueHeaderDays, type QueueHeaderOptions } from "../../../../src/dashboard/surfaces/queue/queue-header.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  root = undefined;
});

const TODAY = "2026-10-30";

const GROUPS = [{ key: "none", label: "None" }, { key: "status", label: "Status" }, { key: "started-by", label: "Started by" }] as const;

function setup({ days: dayInput = {}, options: optionInput = {} }: { days?: Partial<QueueHeaderDays>; options?: Partial<QueueHeaderOptions> } = {}) {
  const days: QueueHeaderDays = { day: TODAY, today: TODAY, onDay: vi.fn(), ...dayInput };
  const options: QueueHeaderOptions = { sort: "attention", order: "newest", onSort: vi.fn(), group: "status", groups: GROUPS, onGroup: vi.fn(),
    active: ["all"], counts: new Map(), onFilter: vi.fn(), ...optionInput };
  const onStartRun = vi.fn();
  return { days, options, onStartRun, element: createElement(QueueHeader, { title: "Person Lookup", startId: "test-start-run", onStartRun, days, options }) };
}

async function render(element: ReturnType<typeof setup>["element"]) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root?.render(createElement(TooltipProvider, { children: element })));
}

const optionsTrigger = () => {
  const found = [...document.querySelectorAll("button")].find(button => button.getAttribute("aria-label")?.startsWith("Options"));
  assert(found);
  return found;
};

async function openOptions() {
  const trigger = optionsTrigger();
  await act(async () => { trigger.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown" })); });
  const menu = document.querySelector('[role="menu"][aria-label="Queue options"]');
  assert(menu);
}

const menuItem = (role: string, text: string) => {
  const found = [...document.querySelectorAll<HTMLElement>(`[role="${role}"]`)].find(item => item.textContent?.includes(text));
  assert(found, `${role} ${text}`);
  return found;
};

it("keeps the keyboard-reachable Start run inside the queue header and leaves no room for another control", async () => {
  const { element, onStartRun } = setup();
  await render(element);
  const header = document.querySelector('header[aria-label="Queue header"]');
  assert(header);
  assert.equal(header.querySelector("h2")?.textContent, "Person Lookup");
  assert.equal(header.querySelector("h2")?.getAttribute("data-hover-label"), "Person Lookup", "a clipped title keeps its full name");
  assert.equal(header.querySelectorAll(".queue-header-actions > *").length, 2);
  const start = header.querySelector<HTMLButtonElement>("#test-start-run");
  assert(start);
  assert.equal(start.getAttribute("aria-label"), "Start run");
  assert.equal(start.tagName, "BUTTON");
  await act(async () => start.click());
  assert.equal(onStartRun.mock.calls.length, 1);
});

it.each([
  ["defaults", {}, {}, "Options"],
  ["an earlier day", { day: "2026-10-29" }, {}, "Options, 1 changed"],
  ["an earlier day, oldest order and a status filter", { day: "2026-10-29" }, { sort: "oldest", order: "oldest", active: ["failed"] }, "Options, 3 changed"],
  ["no grouping", {}, { group: "none" }, "Options, 1 changed"],
] as const)("counts changed options from the grouped day and option props: %s", async (_name, days, options, label) => {
  await render(setup({ days, options }).element);
  assert.equal(optionsTrigger().getAttribute("aria-label"), label);
});

it.each([
  ["another day", "2026-10-29", "Oct 29"],
  ["a day of another year", "2025-12-31", "Dec 31"],
] as const)("names the day beside the title when it is not today: %s", async (_name, day, label) => {
  await render(setup({ days: { day } }).element);
  assert.equal(document.querySelector("h2")?.textContent, "Person Lookup");
  assert.equal(document.querySelector(".queue-header-day")?.textContent, label);
  await openOptions();
  assert.equal(menuItem("menuitem", "Date").querySelector(".queue-options-value")?.textContent, label);
});

it("shows no day beside the title on today", async () => {
  await render(setup({ days: { day: TODAY } }).element);
  assert.equal(document.querySelector(".queue-header-day") === null, true);
  await openOptions();
  assert.equal(menuItem("menuitem", "Date").querySelector(".queue-options-value")?.textContent, "Today");
});

it("ends the calendar at its days and returns to today from the day cell", async () => {
  const { element, days } = setup({ days: { day: "2026-10-29" } });
  await render(element);
  await openOptions();
  const date = menuItem("menuitem", "Date");
  await act(async () => {
    date.focus();
    date.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }));
  });
  const calendar = document.querySelector('[role="menu"][aria-label="Pick a date"]');
  assert(calendar);
  assert.equal([...calendar.querySelectorAll("button")].filter(button => button.textContent === "Today").length, 0);
  const cell = (day: string) => {
    const found = calendar.querySelector<HTMLElement>(`[role="grid"] [role="button"][aria-label*="${day}, 2026"]`);
    assert(found, day);
    return found;
  };
  assert.equal(cell("October 31").getAttribute("aria-disabled"), "true");
  await act(async () => cell("October 31").click());
  assert.deepEqual(vi.mocked(days.onDay).mock.calls, []);
  await act(async () => cell("October 30").click());
  assert.deepEqual(vi.mocked(days.onDay).mock.calls, [[TODAY]]);
});

it("routes Reset to defaults through the grouped day, sort and filter callbacks", async () => {
  const { element, days, options } = setup({ days: { day: "2026-10-29" }, options: { sort: "oldest", order: "oldest", group: "started-by", active: ["failed"] } });
  await render(element);
  await openOptions();
  assert.equal(menuItem("menuitem", "Group by").querySelector(".queue-options-value")?.textContent, "Started by");
  const reset = menuItem("menuitem", "Reset to defaults");
  await act(async () => reset.click());
  assert.deepEqual(vi.mocked(days.onDay).mock.calls, [[TODAY]]);
  assert.deepEqual(vi.mocked(options.onFilter).mock.calls, [[["all"]]]);
  assert.deepEqual(vi.mocked(options.onSort).mock.calls, [["attention", "newest"]]);
  assert.deepEqual(vi.mocked(options.onGroup).mock.calls, [["status"]]);
});

it("turns Attention first off into the grouped order", async () => {
  const { element, options } = setup({ options: { sort: "attention", order: "oldest" } });
  await render(element);
  await openOptions();
  const toggle = menuItem("menuitemcheckbox", "Attention first");
  await act(async () => toggle.click());
  assert.deepEqual(vi.mocked(options.onSort).mock.calls, [["oldest", "oldest"]]);
});

it("does not reset the day when the header already shows today", async () => {
  const { element, days } = setup();
  await render(element);
  await openOptions();
  await act(async () => menuItem("menuitem", "Reset to defaults").click());
  assert.equal(vi.mocked(days.onDay).mock.calls.length, 0);
});
