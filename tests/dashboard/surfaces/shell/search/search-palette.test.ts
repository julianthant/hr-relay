// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { TooltipProvider } from "@radix-ui/react-tooltip";
import { afterEach, expect, it, vi } from "vitest";
import { SearchPalette } from "../../../../../src/dashboard/surfaces/shell/search/search-palette.js";
import { RailSearch } from "../../../../../src/dashboard/surfaces/shell/search/navbar-view.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Element.prototype.scrollIntoView = () => {};
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); });

it("reopens the search palette with an empty query", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(RailSearch, { data: { today: "2026-08-03", counts: {}, results: [] }, workflows: [], onAction: () => {}, onWorkflow: () => {}, onResult: () => {} }))));
  const trigger = () => host.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!;
  const input = () => document.querySelector<HTMLInputElement>('input[aria-label="Search Relay"]');
  await act(async () => trigger().click());
  assert.equal(input()?.value, "");
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.bind(input()!);
  await act(async () => { setValue?.("archer"); input()!.dispatchEvent(new Event("input", { bubbles: true })); });
  assert.equal(input()?.value, "archer");
  const escape = () => act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  await escape();
  assert.equal(input()?.value, "");
  await escape();
  assert.equal(input() === null, true);
  await vi.waitFor(() => assert.equal(document.activeElement === trigger(), true));
  await act(async () => trigger().click());
  assert.equal(input()?.value, "");
});

it("puts the filter tabs after the results, gives workflows their rail icon and routes data destinations", async () => {
  const actions: string[] = [];
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const search = createElement(RailSearch, {
    data: { today: "2026-08-03", counts: {}, results: [] }, workflows: [{ id: "separations", label: "Separations", icon: "UserMinus" }], startKey: "R",
    onAction: (action, _key, close) => {
      actions.push(action);
      close?.();
    },
    onWorkflow: () => {}, onResult: () => {},
  });
  await act(async () => root?.render(createElement(TooltipProvider, null, search)));
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!.click());
  const palette = document.querySelector(".search-palette")!;
  const order = [...palette.querySelector("[cmdk-root]")!.children].filter(child => !child.hasAttribute("cmdk-label")).map(child => {
    if (child.querySelector("[cmdk-input]")) return "input";
    if (child.matches(".search-palette-feedback")) return "feedback";
    if (child.matches('[role="listbox"]')) return "list";
    if (child.matches(".search-palette-chips")) return "tabs";
    return "unknown";
  });
  assert.deepEqual(order, ["input", "feedback", "list", "tabs"]);
  assert.equal(palette.querySelectorAll('[role="listbox"]').length, 1);
  assert.equal(palette.querySelector(".search-palette-feedback")?.textContent, "");
  const rows = [...palette.querySelectorAll(".search-palette-row")];
  assert.deepEqual(rows.slice(0, 6).map(row => row.textContent), ["Start a runR", "Spreadsheets", "Records", "Explorer", "Analytics", "Settings"]);
  assert.equal(palette.querySelector(".search-palette-key") === null, true);
  assert(palette.querySelector("kbd")?.textContent === "R");
  const workflowIcon = rows.find(row => row.textContent === "Separations")!.querySelector("svg")!;
  assert(workflowIcon.classList.contains("lucide-user-minus"));
  for (const label of ["Spreadsheets", "Records", "Explorer", "Analytics"]) {
    await act(async () => { [...document.querySelectorAll<HTMLElement>(".search-palette-row")].find(row => row.textContent === label)!.click(); });
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!.click());
  }
  assert.deepEqual(actions, ["spreadsheets", "records", "explorer", "analytics"]);
});

it("opens the selected spreadsheet by its library key", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const onAction = vi.fn((_action: string, _key?: string, close?: () => void) => close?.());
  const sheets = [{ id: "roster-east", name: "East roster", detail: "July" }];
  const data = { today: "2026-08-03", counts: {}, results: [], sheets };
  const search = createElement(RailSearch, { data, workflows: [], onAction, onWorkflow: () => {}, onResult: () => {} });
  await act(async () => root?.render(createElement(TooltipProvider, null, search)));
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!.click());
  const result = [...document.querySelectorAll<HTMLElement>(".search-palette-row")].find(row => row.textContent === "East rosterJuly");
  assert.ok(result);
  await act(async () => result.click());
  expect(onAction.mock.calls).toStrictEqual([["spreadsheets", "roster-east", expect.any(Function)]]);
  assert.ok(document.querySelector(".search-palette") === null);
});

const run = (n: number) => ({ id: `run-${n}`, subject: `Subject ${n}`, workflow: "Person Lookup", day: "2026-08-03", state: "Done", status: "verifiedDone" as const });
async function openWithMore(more: () => void) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(RailSearch, { data: { today: "2026-08-03", counts: {}, results: [run(1), run(2), run(3)], totalMatches: 40, more }, workflows: [], onAction: () => {}, onWorkflow: () => {}, onResult: () => {} }))));
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!.click());
}

it("asks for the next page of runs when the list is scrolled near its end", async () => {
  const more = vi.fn();
  await openWithMore(more);
  const list = document.querySelector<HTMLElement>(".search-palette-list")!;
  const size = (scrollTop: number) => { for (const [key, value] of Object.entries({ scrollHeight: 1000, clientHeight: 200, scrollTop })) Object.defineProperty(list, key, { value, configurable: true }); };
  size(0);
  await act(async () => { list.dispatchEvent(new Event("scroll")); });
  assert.equal(more.mock.calls.length, 0);
  size(700);
  await act(async () => { list.dispatchEvent(new Event("scroll")); });
  assert.equal(more.mock.calls.length, 1);
});

it.each(["All", "Runs"])("ignores near-end scrolls delivered while hidden under %s", async filter => {
  const more = vi.fn();
  await openWithMore(more);
  const list = document.querySelector<HTMLElement>(".search-palette-list")!;
  Object.defineProperties(list, { scrollHeight: { value: 1000 }, clientHeight: { value: 200 } });
  await act(async () => filterButton(filter).click());
  assert.equal(filterButton(filter).getAttribute("aria-pressed"), "true");
  const visibility = vi.spyOn(document, "visibilityState", "get");
  const change = (state: DocumentVisibilityState) => act(async () => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const scroll = () => act(async () => {
    list.dispatchEvent(new Event("scroll"));
  });
  try {
    list.scrollTop = 700;
    await change("hidden");
    await scroll();
    assert.equal(more.mock.calls.length, 0);
    await change("visible");
    assert.equal(more.mock.calls.length, 0);
    await scroll();
    assert.equal(more.mock.calls.length, 1);
  } finally {
    visibility.mockRestore();
  }
});

it("says how many runs matched and opens all of them", async () => {
  await openWithMore(vi.fn());
  const mark = document.querySelector('[data-run-mark="verifiedDone"]');
  assert.ok(mark?.classList.contains("lucide-circle-check-big") || mark?.classList.contains("lucide-circle-check"), "a finished run has the Queue's mark");
  const all = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find(row => row.textContent === "Show all 40 runs");
  assert.ok(all);
  await act(async () => all.click());
  assert.equal(document.querySelector('.search-palette-chips [aria-pressed="true"]')?.textContent, "Runs");
  assert.doesNotMatch(document.querySelector("[cmdk-list]")?.textContent ?? "", /Show all/u);
  assert.equal(document.activeElement?.getAttribute("aria-label"), "Search Relay");
});

it("asks for the next page itself when the Runs list does not overflow", async () => {
  const more = vi.fn();
  await openWithMore(more);
  assert.equal(more.mock.calls.length, 0);
  await act(async () => { [...document.querySelectorAll<HTMLButtonElement>(".search-palette-chips button")].find(button => button.textContent === "Runs")!.click(); });
  assert.equal(more.mock.calls.length, 1);
});

it.each(["resume", "close", "replace query", "replace cursor", "overflow"])("defers automatic Runs paging after a delayed page settles hidden: %s", async scenario => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const page = Promise.withResolvers<void>();
  const first = vi.fn(() => page.promise.then(() => render(next)));
  const next = vi.fn();
  const replacement = vi.fn();
  const workflows: ComponentProps<typeof SearchPalette>["workflows"] = [];
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = (more: () => void, open = true, query = ""): void => root?.render(createElement(SearchPalette, {
    open, query, workflows, onOpenChange: vi.fn(), onQuery: vi.fn(), notice: "", onCloseAutoFocus: vi.fn(),
    handlers: { onAction: vi.fn(), onWorkflow: vi.fn(), onRun: vi.fn() },
    data: { today: "2026-08-03", counts: {}, results: more === first ? [run(1)] : [run(1), run(2)], totalMatches: 4, more },
  }));
  const change = (state: DocumentVisibilityState) => act(async () => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  try {
    await act(async () => render(first));
    await act(async () => filterButton("Runs").click());
    assert.equal(first.mock.calls.length, 1);
    await change("hidden");
    await act(async () => {
      page.resolve();
      await page.promise;
    });
    assert.equal(next.mock.calls.length, 0);
    await change("hidden");
    if (scenario === "close") await act(async () => render(next, false));
    if (scenario === "replace query") await act(async () => render(replacement, true, "subject"));
    if (scenario === "replace cursor") await act(async () => render(replacement));
    if (scenario === "overflow") Object.defineProperty(document.querySelector("[cmdk-list]")!, "scrollHeight", { value: 400 });
    assert.equal(next.mock.calls.length, 0);
    assert.equal(replacement.mock.calls.length, 0);
    await change("visible");
    await change("hidden");
    await change("visible");
    assert.equal(first.mock.calls.length, 1);
    assert.equal(next.mock.calls.length, scenario === "resume" ? 1 : 0);
    assert.equal(replacement.mock.calls.length, scenario === "replace query" || scenario === "replace cursor" ? 1 : 0);
  } finally {
    visibility.mockRestore();
  }
});

it("is the shared search field and still a combobox driven by the arrow keys and Enter", async () => {
  const actions: string[] = [];
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(RailSearch, { data: { today: "2026-08-03", counts: {}, results: [] }, workflows: [], onAction: action => actions.push(action), onWorkflow: () => {}, onResult: () => {} }))));
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!.click());
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Search Relay"]')!;
  assert(input.closest(".ds-search-field"));
  assert.equal(input.getAttribute("role"), "combobox");
  assert.equal(input.id, document.querySelector<HTMLLabelElement>("[cmdk-label]")!.htmlFor);
  assert.equal(input.getAttribute("aria-controls"), document.querySelector("[cmdk-list]")!.id);
  await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); });
  await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  assert.deepEqual(actions, ["spreadsheets"]);
});

it("keeps cmdk's query state: ArrowDown to Spreadsheets, typing s, then Enter activates the new first result", async () => {
  const actions: string[] = [];
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(RailSearch, { data: { today: "2026-08-03", counts: {}, results: [] }, workflows: [], startKey: "R", onAction: action => actions.push(action), onWorkflow: () => {}, onResult: () => {} }))));
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!.click());
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Search Relay"]')!;
  assert.equal(input.getAttribute("aria-autocomplete"), "list");
  await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); });
  assert.equal(document.getElementById(input.getAttribute("aria-activedescendant")!)?.textContent, "Spreadsheets");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "s");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  assert.equal(document.getElementById(input.getAttribute("aria-activedescendant")!)?.textContent?.startsWith("Start a run"), true);
  await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  assert.deepEqual(actions, ["start"]);
});

it("marks a run without a dashboard page and keeps it from being chosen", async () => {
  const onResult = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(RailSearch, { data: { today: "2026-08-03", counts: {}, results: [{ ...run(1), workflow: "Check in UCPath", unopenable: true }], totalMatches: 1 }, workflows: [], onAction: () => {}, onWorkflow: () => {}, onResult }))));
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!.click());
  const item = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find(node => node.textContent?.includes("Check in UCPath"))!;
  assert.match(item.textContent ?? "", /Cannot open/u);
  assert.equal(item.getAttribute("aria-disabled"), "true");
  await act(async () => item.click());
  assert.equal(onResult.mock.calls.length, 0);
});

async function openSearch(data: Partial<ComponentProps<typeof RailSearch>["data"]> = {}) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const onAction = vi.fn();
  await renderSearch(data, onAction);
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!.click());
  return onAction;
}

async function renderSearch(data: Partial<ComponentProps<typeof RailSearch>["data"]>, onAction: ComponentProps<typeof RailSearch>["onAction"]) {
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(RailSearch, {
    data: { today: "2026-08-03", counts: {}, results: [], ...data }, workflows: [], onAction, onWorkflow: vi.fn(), onResult: vi.fn(),
  }))));
}

function filterButton(label: string) {
  const button = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Filter results"] button')].find(item => item.textContent === label);
  assert.ok(button);
  return button;
}

it("leaves Enter on a search filter to the button without launching the selected action", async () => {
  const onAction = await openSearch();
  const button = filterButton("Workflows");
  const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  await act(async () => {
    button.focus();
    if (button.dispatchEvent(enter)) button.click();
  });
  assert.equal(onAction.mock.calls.length, 0);
  assert.equal(button.getAttribute("aria-pressed"), "true");
});

it("clears the active option when a filter removes every match", async () => {
  await openSearch();
  const input = document.querySelector<HTMLInputElement>('[role="combobox"]')!;
  assert.ok(document.getElementById(input.getAttribute("aria-activedescendant")!));
  await act(async () => filterButton("Workflows").click());
  assert.equal(document.querySelectorAll('[role="option"]').length, 0);
  assert.equal(input.hasAttribute("aria-activedescendant"), false);
  await act(async () => filterButton("All").click());
  assert.ok(document.getElementById(input.getAttribute("aria-activedescendant")!));
});

it("only shows pending run reads on filters that include runs", async () => {
  const more = vi.fn();
  await openSearch({ loading: true, more });
  const pending = () => document.querySelector('[aria-label="Loading runs"]');
  assert.ok(pending());
  await act(async () => filterButton("Workflows").click());
  assert.equal(pending() === null, true);
  assert.equal(document.querySelector('[role="dialog"] [role="status"]')?.textContent, "No matches");
  await act(async () => { document.querySelector('[role="listbox"]')!.dispatchEvent(new Event("scroll")); });
  assert.equal(more.mock.calls.length, 0);
  await act(async () => filterButton("Runs").click());
  assert.ok(pending());
});

const retryButtons = () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button[aria-label="Retry"]')];

it.each(["All", "Runs"])("keeps the loaded runs under %s and retries a failed next page only from Retry", async filter => {
  const retryMore = vi.fn();
  const results = [run(1), run(2)];
  const onAction = await openSearch({ results, totalMatches: 40, retryMore });
  const input = document.querySelector<HTMLInputElement>('[role="combobox"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "server-only");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => filterButton(filter).click());
  const list = document.querySelector<HTMLElement>(".search-palette-list")!;
  Object.defineProperties(list, { scrollHeight: { value: 1000 }, clientHeight: { value: 200 } });
  list.scrollTop = 700;
  await act(async () => { list.dispatchEvent(new Event("scroll")); });
  const feedback = document.querySelector(".search-palette-feedback")!;
  assert.equal(feedback.textContent, "Could not load more runs");
  assert.equal(document.querySelectorAll('[data-value^="run:"]').length, 2);
  assert.equal(retryButtons().length, 1);
  assert.ok(feedback.contains(retryButtons()[0]));
  assert.doesNotMatch(list.textContent ?? "", /Show all/u);
  assert.equal(retryMore.mock.calls.length, 0);
  await act(async () => {
    const button = retryButtons()[0];
    button.focus();
    if (button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))) button.click();
  });
  assert.equal(retryMore.mock.calls.length, 1);
  assert.equal(onAction.mock.calls.length, 0);
  assert.equal(document.activeElement?.getAttribute("role"), "combobox");
  await renderSearch({ results: [...results, run(3)], totalMatches: 40, more: vi.fn() }, onAction);
  assert.equal(input.value, "server-only");
  assert.ok(document.activeElement === input);
  assert.equal(retryButtons().length, 0);
  assert.equal(list.querySelectorAll('[data-value^="run:"]').length, 3);
  assert.equal(list.textContent?.includes("Show all 40 runs"), filter === "All");
});

it("shows a failed next page beside a spreadsheet failure and clears it from other filters", async () => {
  await openSearch({ results: [run(1)], totalMatches: 40, retryMore: vi.fn(), sheetsUnavailable: "Library unavailable." });
  const feedback = document.querySelector(".search-palette-feedback")!;
  assert.equal(feedback.textContent, "Could not load more runs or spreadsheets");
  assert.equal(retryButtons().length, 1);
  for (const filter of ["Actions", "Workflows", "Spreadsheets"]) {
    await act(async () => filterButton(filter).click());
    assert.equal(feedback.textContent, "");
    assert.equal(retryButtons().length, 0);
  }
  assert.equal(document.querySelector(".search-palette-empty")?.textContent, "Could not load spreadsheets");
});

it("reports each failed source without passing off unavailable results as empty", async () => {
  await openSearch({ unavailable: "Search unavailable.", sheetsUnavailable: "Library unavailable." });
  const notices = () => [...document.querySelectorAll('[role="dialog"] [role="status"]')].map(el => el.textContent).join(" ");
  assert.equal(notices(), "Could not load runs or spreadsheets");
  const field = document.querySelector('[role="combobox"]');
  const select = async (label: string) => {
    const button = filterButton(label);
    await act(async () => {
      button.focus();
      button.click();
    });
    assert.ok(document.activeElement === field);
  };
  await select("Spreadsheets");
  assert.equal(notices(), "Could not load spreadsheets");
  await select("Runs");
  assert.equal(notices(), "Could not load runs");
  await act(async () => filterButton("Workflows").click());
  assert.equal(notices(), "No matches");
});
