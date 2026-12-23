// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PageHeading, PageRowHeader, TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { MacWindow } from "../../../../src/dashboard/surfaces/shell/mac-window.js";
import { inMacWindow } from "../../../../src/dashboard/surfaces/shell/mac-window-model.js";

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/150.0.0.0 Electron/45.5.0 Safari/537.36";
const BROWSER = MAC.replace("Electron/45.5.0 ", "");
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });

let root: Root | undefined;
let history: EventTarget & { canGoBack: boolean; canGoForward: boolean };

beforeEach(() => {
  history = Object.assign(new EventTarget(), { canGoBack: false, canGoForward: false });
  Reflect.set(window, "navigation", history);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  Reflect.deleteProperty(window, "navigation");
  vi.restoreAllMocks();
});

async function open(agent: string, page: ReactNode, { collapsed = false, railCovered = false } = {}) {
  vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(agent);
  const setCollapsed = vi.fn();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const frame = createElement(MacWindow, { collapse: [collapsed, setCollapsed], railCovered, children: createElement("main", null, page) });
  await act(async () => root?.render(createElement(TooltipProvider, { children: frame })));
  return setCollapsed;
}

const button = (label: string) => {
  const found = document.querySelector<HTMLButtonElement>(`.window-row button[aria-label="${label}"]`);
  assert(found, label);
  return found;
};

const heading = createElement(PageHeading, { title: "Analytics", description: "Last seven days", actions: createElement("button", null, "Export") });

it.each([
  ["the Mac window", MAC, true],
  ["a browser on a Mac", BROWSER, false],
  ["the Windows app", MAC.replace("Macintosh; Intel Mac OS X 10_15_7", "Windows NT 10.0; Win64; x64"), false],
])("tells %s apart", (_name, agent, expected) => {
  assert.equal(inMacWindow(agent), expected);
});

it("puts a page's title and actions into the window row and keeps its description on the page", async () => {
  await open(MAC, heading);
  assert.equal(document.querySelector(".window-row-title h1, .window-row-title h2")?.textContent, "Analytics");
  assert.equal(document.querySelector(".window-row-actions")?.textContent, "Export");
  assert.equal(document.querySelector("main")?.textContent, "Last seven days");
});

it("keeps the page heading and a labelled header in the page in a browser", async () => {
  const queue = createElement(PageRowHeader, { label: "Queue header", className: "queue-header", title: createElement("h2", null, "Person Lookup"), actions: createElement("button", null, "Start run") });
  await open(BROWSER, [createElement("div", { key: "heading" }, heading), createElement("div", { key: "queue" }, queue)]);
  assert.equal(document.querySelector(".window-row"), null);
  assert.equal(document.querySelector("main .ds-page-heading")?.textContent?.includes("Analytics"), true);
  assert.equal(document.querySelector('main header[aria-label="Queue header"]')?.textContent, "Person LookupStart run");
});

it("collapses the sidebar from the row and rests while Settings covers it", async () => {
  const setCollapsed = await open(MAC, heading);
  await act(async () => button("Collapse sidebar").click());
  expect(setCollapsed).toHaveBeenCalledWith(true);
  await act(async () => root?.unmount());
  await open(MAC, heading, { collapsed: true, railCovered: true });
  assert.equal(button("Expand sidebar").disabled, true);
  assert.equal(document.querySelector(".window-row")?.hasAttribute("data-collapsed"), false);
});

it("enables Back and Forward only while the history has that step", async () => {
  const back = vi.spyOn(window.history, "back").mockImplementation(() => undefined);
  await open(MAC, heading);
  assert.equal(button("Back").disabled, true);
  assert.equal(button("Forward").disabled, true);
  history.canGoBack = true;
  await act(async () => { history.dispatchEvent(new Event("currententrychange")); });
  assert.equal(button("Forward").disabled, true);
  await act(async () => button("Back").click());
  expect(back).toHaveBeenCalledOnce();
});
