// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardApp } from "../../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient, type DashboardClient } from "../../../../src/dashboard/client/index.js";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { createPersonPreferences } from "../../../../src/dashboard/state/person-preferences-model.js";
import { AddWorkers } from "../../../../src/dashboard/surfaces/sessions/add-workers.js";
import { MacSidebar, WorkflowMenu } from "../../../../src/dashboard/surfaces/shell/mac-window.js";
import { inMacWindow, MacWindowContext, visibleFocusTarget } from "../../../../src/dashboard/surfaces/shell/mac-window-model.js";
import type { WorkflowCatalogEntry } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { createFixtureBff } from "../../../support/helpers/dashboard/fixture-bff.js";
import { FIXTURE_DAY_WIRE } from "../../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../../support/helpers/dashboard/mock-world/workflow-composition.js";

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/150.0.0.0 Electron/45.5.0 Safari/537.36";
const BROWSER = MAC.replace("Electron/45.5.0 ", "");
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
Element.prototype.scrollIntoView = () => {};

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
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  Reflect.deleteProperty(window, "navigation");
  vi.restoreAllMocks();
});

async function openDashboard(agent: string) {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  const client: DashboardClient = { ...transport, subscribeDay: input => {
    queueMicrotask(() => {
      input.onDay(FIXTURE_DAY_WIRE);
      input.onState({ state: "live" });
    });
    return { select() {}, close: () => undefined };
  } };
  window.history.replaceState(null, "", `/?day=${FIXTURE_DAY_WIRE.day}`);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const dashboard = createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION, previewPreferences: createPersonPreferences("preview") });
  const shown = createElement(MacWindowContext.Provider, { value: inMacWindow(agent) }, dashboard);
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children: shown })));
  await vi.waitFor(() => assert(document.querySelector(".workspace-rail")));
}

const labels = (area: string) => [...document.querySelectorAll(`${area} button`)].map(button => button.getAttribute("aria-label"));

const button = (label: string) => {
  const found = document.querySelector<HTMLButtonElement>(`.window-controls button[aria-label="${label}"]`);
  assert(found, label);
  return found;
};

it.each([
  ["the Mac window", MAC, true],
  ["a browser on a Mac", BROWSER, false],
  ["the Windows app", MAC.replace("Macintosh; Intel Mac OS X 10_15_7", "Windows NT 10.0; Win64; x64"), false],
])("tells %s apart", (_name, agent, expected) => {
  assert.equal(inMacWindow(agent), expected);
});

async function render(element: ReactElement) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root?.render(createElement(TooltipProvider, { children: element })));
}

it("hides the whole sidebar from the row and brings the bell into it", async () => {
  await openDashboard(MAC);
  assert.equal(document.querySelectorAll("[data-app-root][data-mac-window]").length, 1);
  assert.deepEqual(labels(".window-controls"), ["Collapse sidebar", "Back", "Forward"]);
  assert.equal(labels(".workspace-rail-header").includes("Collapse sidebar"), false);
  assert.equal(document.querySelectorAll(".workspace-rail .notice-bell").length, 1);
  await act(async () => button("Collapse sidebar").click());
  assert.deepEqual(labels(".window-controls").slice(0, 3), ["Expand sidebar", "Back", "Forward"]);
  assert.equal(document.querySelectorAll(".window-controls .notice-bell").length, 1);
  assert.equal(document.querySelectorAll(".notice-bell").length, 1);
  assert.equal(document.querySelector(".window-sidebar")?.hasAttribute("data-hidden"), true);
  assert.equal(document.querySelector(".workspace-rail")?.hasAttribute("data-collapsed"), false);
  await act(async () => button("Expand sidebar").click());
  assert.equal(document.querySelector(".window-sidebar")?.hasAttribute("data-hidden"), false);
});

it("keeps the toggle in the sidebar header and a plain title in a browser", async () => {
  await openDashboard(BROWSER);
  assert.equal(document.querySelectorAll("[data-mac-window]").length, 0);
  assert.equal(document.querySelector(".window-controls") === null, true);
  assert.equal(document.querySelector(".window-sidebar") === null, true);
  assert.equal(document.querySelector(".workflow-menu-trigger") === null, true);
  assert.equal(labels(".workspace-rail-header")[0], "Collapse sidebar");
});

describe("the hidden sidebar at the window edge", () => {
  const floating = () => document.querySelector(".window-sidebar")?.hasAttribute("data-peek");
  const point = (type: "pointerover" | "pointerout") => act(async () => {
    document.querySelector(".window-sidebar")?.dispatchEvent(new MouseEvent(type, { bubbles: true }));
  });
  const escape = () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  const focus = (selector: string) => act(async () => document.querySelector<HTMLElement>(selector)?.focus());
  const sidebar = (hidden: boolean, onHide = vi.fn()) => createElement(MacSidebar, {
    hidden, onHide, bell: null, children: createElement("button", { type: "button", id: "inside" }, "Search"),
  });

  it("floats while the pointer is over it", async () => {
    await render(sidebar(true));
    assert.equal(floating(), false);
    await point("pointerover");
    assert.equal(floating(), true);
    await point("pointerout");
    assert.equal(floating(), false);
  });

  it("floats for keyboard focus until the focus leaves it", async () => {
    await render(sidebar(true));
    await focus(".window-edge");
    assert.equal(floating(), true);
    await focus("#inside");
    assert.equal(floating(), true);
    await focus('.window-controls button[aria-label="Expand sidebar"]');
    assert.equal(floating(), false);
  });

  it("closes on Escape, but leaves Escape to an open menu first", async () => {
    await render(sidebar(true));
    await point("pointerover");
    const menu = document.body.appendChild(document.createElement("div"));
    menu.setAttribute("role", "menu");
    menu.setAttribute("data-open", "");
    await escape();
    assert.equal(floating(), true);
    menu.remove();
    await escape();
    assert.equal(floating(), false);
  });

  it.each([
    ["Escape", escape],
    ["the pointer leaving", () => point("pointerout")],
  ])("hands the focus inside it to the sidebar button when %s closes it", async (_name, close) => {
    await render(sidebar(true));
    await point("pointerover");
    await focus("#inside");
    await close();
    assert.equal(floating(), false);
    assert.equal(document.activeElement?.getAttribute("aria-label"), "Expand sidebar");
  });

  it("opens again when its edge is pressed after Escape", async () => {
    await render(sidebar(true));
    const expanded = () => document.querySelector(".window-edge")?.getAttribute("aria-expanded");
    await focus(".window-edge");
    assert.equal(expanded(), "true");
    await escape();
    assert.equal(expanded(), "false");
    assert.equal(document.activeElement?.className, "window-edge");
    await act(async () => document.querySelector<HTMLElement>(".window-edge")?.click());
    assert.equal(expanded(), "true");
    assert.equal(floating(), true);
  });

  it.each([[true, "Expand sidebar"], [false, null]])("returns focus to a control that can take it while hidden is %s", async (hidden, label) => {
    await render(sidebar(hidden));
    const inside = document.querySelector<HTMLElement>("#inside");
    assert(inside);
    assert.equal(visibleFocusTarget(inside).getAttribute("aria-label"), label);
  });

  it("takes the focus to the sidebar button when Add workers closes", async () => {
    const workers = createElement(AddWorkers, {
      data: { state: "ready", workers: [] }, workflows: [{ id: "person-lookup", label: "Person Lookup" }], onAdd: vi.fn(), onAdded: vi.fn(),
    });
    await render(createElement(MacSidebar, { hidden: true, onHide: vi.fn(), bell: null, children: workers }));
    await act(async () => document.querySelector<HTMLElement>('button[aria-label="Add workers"]')?.click());
    const cancel = [...document.querySelectorAll<HTMLElement>('[role="dialog"] button')].find(found => found.textContent === "Cancel");
    assert(cancel);
    await act(async () => cancel.click());
    await vi.waitFor(() => assert.equal(document.activeElement?.getAttribute("aria-label"), "Expand sidebar"));
  });

  it("stays open for good with the sidebar button", async () => {
    const onHide = vi.fn();
    await render(sidebar(true, onHide));
    await point("pointerover");
    await act(async () => button("Expand sidebar").click());
    expect(onHide).toHaveBeenCalledExactlyOnceWith(false);
    assert.equal(floating(), false);
  });

  it("has no edge while the sidebar is open", async () => {
    await render(sidebar(false));
    assert.equal(document.querySelector(".window-edge") === null, true);
    await point("pointerover");
    assert.equal(floating(), false);
  });
});

it("opens the workflows in their groups from the name, checks the current one and marks those that wait for the operator", async () => {
  const entry = (id: string, label: string, categoryId: string): WorkflowCatalogEntry => ({
    id, label, categoryId, role: { kind: "standalone" }, icon: "Upload", source: "served", launch: { state: "served" },
  });
  const onSelect = vi.fn();
  await render(createElement(WorkflowMenu, {
    label: "Person Lookup", active: "person-lookup", onSelect,
    workflows: [entry("onboarding", "Onboarding", "onboarding"), entry("separations", "Separations", "separation"), entry("person-lookup", "Person Lookup", "search")],
    counts: [{ workflowId: WorkflowIdSchema.parse("separations"), count: 1, statusCounts: [{ status: "blocked", count: 1 }] },
      { workflowId: WorkflowIdSchema.parse("onboarding"), count: 2, statusCounts: [{ status: "failed", count: 2 }] }],
  }));
  const trigger = document.querySelector(".workflow-menu-trigger");
  assert.equal(trigger?.textContent, "Person Lookup");
  assert.equal(trigger?.hasAttribute("title"), false);
  await act(async () => { trigger?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown" })); });
  assert.deepEqual([...document.querySelectorAll('[data-slot="dropdown-menu-label"]')].map(heading => heading.textContent), ["Lookup", "Separations", "Onboarding"]);
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
  assert.deepEqual(items.map(item => item.textContent), ["Person Lookup", "Separations, needs you", "Onboarding"]);
  assert.deepEqual(items.map(item => item.getAttribute("aria-checked")), ["true", "false", "false"]);
  await act(async () => items[1]?.click());
  assert.equal(onSelect.mock.calls[0]?.[0], "separations");
});

it("enables Back and Forward only while the history has that step", async () => {
  const back = vi.spyOn(window.history, "back").mockImplementation(() => undefined);
  await render(createElement(MacSidebar, { hidden: false, onHide: vi.fn(), bell: null, children: null }));
  assert.equal(button("Back").disabled, true);
  assert.equal(button("Forward").disabled, true);
  history.canGoBack = true;
  await act(async () => { history.dispatchEvent(new Event("currententrychange")); });
  assert.equal(button("Forward").disabled, true);
  await act(async () => button("Back").click());
  expect(back).toHaveBeenCalledOnce();
});
