// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import type { RunLogSnapshot } from "../../../../src/dashboard/state/run-log-identity.js";
import { rowSteps } from "../../../../src/dashboard/state/run-log-rows.js";
import { LogPanel, type LogPanelBody } from "../../../../src/dashboard/surfaces/run-detail/log-panel.js";
import type { LogScreenshot, LogStep } from "../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import type { LogTimelineStage } from "../../../../src/dashboard/surfaces/run-detail/logs/log-timeline-model.js";
import { RUN_DECISIONS } from "../../../support/fixtures/dashboard/run-panel-story-fixtures.js";

const TIME = "09:10:00";
const LOOKUP: LogStep = { id: "lookup", title: "Find the person", system: "UCPath", time: TIME, entries: [
  { kind: "fields", id: "found", fields: [{ id: "eid", time: TIME, kind: "read", label: "EID", value: "10000001" }] },
  { kind: "note", id: "opened", time: TIME, message: "Opened the search page" },
] };
const waiting = (id: string): LogStep => ({ id, title: "Save the termination", time: TIME, entries: [
  { kind: "decision", id, time: TIME, decision: RUN_DECISIONS["write-parked"] },
] });
const MISSING_CAPTURE = { sections: [], detail: { captures: { state: "error", code: "DIAGNOSTIC_BUNDLE_BYTES_MISSING" } }, logs: { rows: [{
  kind: "note", logId: "capture", sequence: 1, native: { order: 1, nodeId: "lookup" },
  note: { at: "2026-08-03T16:10:00.000Z", level: "info", message: "Screenshot saved", screenshot: { artifactId: "capture" } },
}] } } as unknown as RunLogSnapshot;
const missingCapture = () => rowSteps(MISSING_CAPTURE, { artifactUrl: id => id }).map(({ step }) => step);
const TIMELINE: readonly LogTimelineStage[] = [{ id: "lookup", label: "Find the person", state: "completed", stepId: "lookup", substeps: [] }];

let host: HTMLElement;
let root: Root;
const show = (steps: readonly LogStep[], body?: LogPanelBody, key = "run") => act(async () => root.render(
  createElement(TooltipProvider, null, createElement(LogPanel, { key, title: "Alex Morgan", steps, timeline: TIMELINE, body })),
));
const data = () => host.querySelector<HTMLElement>('[role="region"][aria-label="Run data"]');
const logs = () => host.querySelector<HTMLElement>('[role="region"][aria-label="Run logs"]');
const button = (name: string) => [...host.querySelectorAll("button")].find(node => (node.getAttribute("aria-label") ?? node.textContent) === name);

const toggle = () => button("View logs") ?? button("View data");

async function choose(value: "data" | "logs") {
  const control = button(`View ${value}`);
  assert.ok(control);
  await act(async () => control.click());
}

async function openMenu() {
  const more = button("More actions");
  assert.ok(more);
  await act(async () => {
    more.click();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].filter(item => item.textContent?.startsWith("View "));
}

const headerButtons = () => [...toggle()?.closest("header")?.querySelectorAll("button") ?? []];
const focusedStep = () => [...logs()?.querySelectorAll("section") ?? []].findIndex(step => step.contains(document.activeElement));
const nextFrame = () => act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });

async function press(control: HTMLElement, input: "mouse" | "keyboard") {
  await act(async () => {
    if (input === "keyboard") control.focus();
    if (input === "mouse" || control.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))) control.click();
  });
}

function assertView(expected: "data" | "logs") {
  assert.equal(toggle()?.getAttribute("aria-label"), expected === "data" ? "View logs" : "View data");
  assert.equal(data() !== null, expected === "data");
  assert.equal(logs()?.closest(".invisible") !== null, expected === "data");
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.scrollTo = () => undefined;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the Data and Logs views", () => {
  it.each(["data", "logs"] as const)("suspends %s screenshot previews under a failed-refresh cover", async view => {
    const late = Promise.withResolvers<{ url: string; release: () => void }>();
    const release = vi.fn();
    const fetchAuthenticatedResource = vi.fn((source: string, _signal: AbortSignal) => source.endsWith("/pending")
      ? late.promise : Promise.resolve({ url: `blob:${source}`, release: vi.fn() }));
    const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => { throw new Error("Unexpected dashboard request"); } });
    const client = { ...transport, fetchAuthenticatedResource };
    const render = (steps: readonly LogStep[], cover?: string) => act(async () => root.render(createElement(DashboardClientProvider, { client,
      children: createElement(TooltipProvider, null, createElement(LogPanel, { title: "Run", steps, timeline: TIMELINE, body: { cover } })) })));
    const withCaptures = (next: string): LogStep => ({ ...LOOKUP, entries: [...LOOKUP.entries, {
      kind: "decision", id: "captures", time: TIME, decision: { title: "Screenshot", state: "recorded",
        screenshots: ["kept", next].map<LogScreenshot>(name => ({ src: `/artifacts/v1/${name}`, alt: name, time: TIME, width: 850, height: 300, kind: "browser" })) },
    }] });
    const reads = () => fetchAuthenticatedResource.mock.calls.map(([source]) => source);
    const images = () => (view === "data" ? data() : logs())?.querySelectorAll("img");
    await render([LOOKUP]);
    if (view === "logs") await choose(view);
    await render([withCaptures("pending")]);
    assert.deepEqual(reads(), ["/artifacts/v1/kept", "/artifacts/v1/pending"]);
    const kept = images()?.[0];
    assert.equal(kept?.getAttribute("src"), "blob:/artifacts/v1/kept");
    const [, signal] = fetchAuthenticatedResource.mock.calls[1];
    assert.equal(signal.aborted, false);
    await render([withCaptures("pending")], "Could not load logs");
    assert.equal(host.querySelector("[data-log-cover]")?.textContent, "Could not load logs");
    assert.equal(signal.aborted, true);
    await act(async () => late.resolve({ url: "blob:late", release }));
    assert.equal(release.mock.calls.length, 1);
    await render([withCaptures("current")], "Could not load logs");
    assert.deepEqual(reads(), ["/artifacts/v1/kept", "/artifacts/v1/pending"]);
    assert.equal(images()?.length, 1);
    await render([withCaptures("current")]);
    assert.deepEqual(reads().slice(2), ["/artifacts/v1/current"]);
    assert.ok(images()?.[0] === kept);
    assert.equal(images()?.[1]?.getAttribute("src"), "blob:/artifacts/v1/current");
  });

  it("opens an ordinary run on its recorded values, directly below the timeline", async () => {
    await show([LOOKUP], { summary: { facts: [{ label: "Document", value: "T00000001" }], ended: true } });
    assertView("data");
    assert.equal(host.querySelector('nav[aria-label="Run timeline"]')?.nextElementSibling?.contains(data()), true);
    assert.equal(toggle()?.closest("header") !== null, true);
    const terms = [...data()?.querySelectorAll("dl > div") ?? []].map(row => [row.querySelector("dt")?.textContent, row.querySelector("dd")?.textContent]);
    assert.deepEqual(terms, [["Document", "T00000001"], ["EID", "10000001"]]);
    assert.doesNotMatch(data()?.textContent ?? "", /Opened the search page/u);
  });

  it.each<["data" | "logs", string, readonly LogStep[]]>([
    ["data", "nothing", [LOOKUP]],
    ["logs", "nothing", [LOOKUP]],
    ["data", "a decision", [LOOKUP, waiting("save")]],
    ["logs", "a decision", [LOOKUP, waiting("save")]],
  ])("orders the header Search, other view, More on %s while %s waits", async (view, _waits, steps) => {
    await show(steps);
    if (button(`View ${view}`)) await choose(view);
    assertView(view);
    const other = view === "data" ? "View logs" : "View data";
    assert.deepEqual(headerButtons().map(control => control.getAttribute("aria-label")), ["Search logs", other, "More actions"]);
    assert.deepEqual(headerButtons().map(control => control.tabIndex), [0, 0, 0]);
    assert.deepEqual((await openMenu()).map(item => item.textContent), [other]);
  });

  it.each([
    [false, false, "No data to show yet"], [false, true, "No data to show"],
    [true, false, "Key facts unavailable"], [true, true, "Key facts unavailable"],
  ])("tells an empty run from unread key facts, unavailable %s and ended %s", async (factsUnavailable, ended, title) => {
    await show([], { summary: { facts: [], factsUnavailable, ended } });
    assert.equal(data()?.textContent, title);
  });

  it.each([
    [false, false, "Screenshot unavailable"], [false, true, "Screenshot unavailable"], [true, true, "Key facts and screenshot unavailable"],
  ])("names a recorded screenshot whose file is gone when nothing else is left, unavailable %s and ended %s", async (factsUnavailable, ended, title) => {
    await show(missingCapture(), { summary: { facts: [], factsUnavailable, ended } });
    assertView("data");
    assert.equal(data()?.textContent, title);
  });

  it("names the missing screenshot of an answered review and not one that was never taken", async () => {
    const reviewed = (unavailableCapture: string): readonly LogStep[] => [{ id: "review", title: "Review", time: TIME, entries: [
      { kind: "decision", id: "review", time: TIME, decision: { title: "Identity approved", state: "recorded", unavailableCapture } },
    ] }];
    const body = { summary: { facts: [], ended: true } };
    await show(reviewed("Screenshot unavailable."), body);
    assert.equal(data()?.textContent, "Screenshot unavailable");
    await show(reviewed("No screenshot: the page had already closed."), body);
    assert.equal(data()?.textContent, "No data to show");
  });

  it("shows recorded values in place of the missing screenshot message", async () => {
    await show([LOOKUP, ...missingCapture()], { summary: { facts: [], ended: true } });
    assert.equal(data()?.querySelector("dd")?.textContent, "10000001");
    assert.doesNotMatch(data()?.textContent ?? "", /unavailable|No data to show/iu);
  });

  it.each([[true, ["Key facts", "Find the person"]], [false, ["Find the person"]]])("names key facts above recorded steps when unavailable is %s", async (factsUnavailable, headings) => {
    await show([LOOKUP], { summary: { facts: [], factsUnavailable, ended: true } });
    assert.deepEqual([...data()?.querySelectorAll("h3") ?? []].map(heading => heading.textContent), headings);
    assert.equal(data()?.textContent?.includes("Unavailable"), factsUnavailable);
    assert.equal(data()?.querySelector("dd")?.textContent, "10000001");
  });

  it("keeps the chosen view across updates and starts the next run on Data", async () => {
    await show([LOOKUP]);
    const feed = logs();
    await choose("logs");
    assertView("logs");
    await show([LOOKUP, { ...LOOKUP, id: "second" }]);
    assertView("logs");
    assert.equal(logs() === feed, true);
    await show([LOOKUP], undefined, "next");
    assertView("data");
  });

  it("keeps the keyboard on the header button while it changes the view", async () => {
    await show([LOOKUP]);
    const control = toggle();
    assert.ok(control);
    control.focus();
    await choose("logs");
    assertView("logs");
    assert.equal(document.activeElement === control, true);
    await choose("data");
    assertView("data");
    assert.equal(document.activeElement === control, true);
  });

  it.each([["data", "logs"], ["logs", "data"]] as const)("changes the view from %s to %s in the run menu", async (from, to) => {
    await show([LOOKUP]);
    if (from === "logs") await choose("logs");
    const items = await openMenu();
    assert.deepEqual(items.map(item => item.textContent), [`View ${to}`]);
    await act(async () => items[0].click());
    assertView(to);
  });

  it("opens Logs for an unresolved decision and leaves a manual return to Data alone", async () => {
    await show([LOOKUP, waiting("save")]);
    assertView("logs");
    await choose("data");
    await show([LOOKUP, { ...waiting("save") }]);
    assertView("data");
    await choose("logs");
    assertView("logs");
  });

  it.each([
    ["the header button", "mouse"], ["the header button", "keyboard"], ["the run menu", "mouse"], ["the run menu", "keyboard"],
  ] as const)("brings the waiting step into view from Data through %s with the %s", async (route, input) => {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const step = this instanceof HTMLElement ? [...logs()?.querySelectorAll("section") ?? []].indexOf(this) : -1;
      return new DOMRect(0, step < 0 ? 0 : step * 500 - (logs()?.scrollTop ?? 0), 0, 0);
    });
    await show([LOOKUP, waiting("save"), { ...LOOKUP, id: "later" }]);
    await nextFrame();
    const feed = logs();
    assert.ok(feed);
    feed.scrollTop = 0;
    await choose("data");
    assert.equal(feed.scrollTop, 0);
    const control = route === "the run menu" ? (await openMenu())[0] : button("View logs");
    assert.ok(control);
    await press(control, input);
    assertView("logs");
    await act(async () => vi.waitFor(() => {
      assert.equal(document.querySelector('[role="menu"]') === null, true);
      assert.equal(focusedStep(), 1);
    }));
    await nextFrame();
    assert.equal(focusedStep(), 1);
    assert.equal(feed.scrollTop, 500);
  });

  it("returns to the same place in Logs, with focus on the header button, when nothing waits", async () => {
    await show([LOOKUP, { ...LOOKUP, id: "second" }]);
    await choose("logs");
    const feed = logs();
    assert.ok(feed);
    feed.scrollTop = 120;
    await choose("data");
    const control = button("View logs");
    assert.ok(control);
    await press(control, "keyboard");
    await nextFrame();
    assertView("logs");
    assert.equal(feed.scrollTop, 120);
    assert.equal(document.activeElement === control, true);
  });

  it("keeps the keyboard in the search field when a search leaves Data while a decision waits", async () => {
    await show([LOOKUP, waiting("save")]);
    await choose("data");
    const search = button("Search logs");
    assert.ok(search);
    await press(search, "keyboard");
    await nextFrame();
    assertView("logs");
    assert.equal(document.activeElement?.getAttribute("aria-label"), "Search logs");
    assert.equal(document.activeElement?.tagName, "INPUT");
    assert.deepEqual(headerButtons().slice(-2).map(control => control.getAttribute("aria-label")), ["View data", "More actions"]);
  });

  it("opens Logs when a decision arrives, and again for a different one, without losing focus", async () => {
    await show([LOOKUP]);
    data()?.focus();
    assert.equal(document.activeElement === data(), true);
    await show([LOOKUP, waiting("save")]);
    assertView("logs");
    assert.equal(document.activeElement?.getAttribute("aria-label"), "Selected run logs");
    await choose("data");
    await show([LOOKUP, waiting("save"), waiting("next-save")]);
    assertView("logs");
  });

  it.each<[string, readonly LogStep[], "data" | "logs", number]>([
    ["is answered elsewhere", [LOOKUP, { ...waiting("save"), entries: [
      { kind: "decision", id: "save", time: TIME, decision: { title: "Termination saved", state: "recorded" } },
    ] }], "data", -1],
    ["is followed by another", [LOOKUP, waiting("save"), waiting("next-save")], "logs", 2],
  ])("keeps the focused header button when the decision behind Data %s, then returns to what waits now", async (_change, steps, expected, step) => {
    await show([LOOKUP, waiting("save")]);
    await choose("data");
    const control = button("View logs");
    assert.ok(control);
    control.focus();
    await show(steps);
    await nextFrame();
    assertView(expected);
    assert.equal(toggle() === control, true);
    assert.equal(document.activeElement === control, true);
    if (expected === "logs") await choose("data");
    await press(control, "keyboard");
    await nextFrame();
    assertView("logs");
    assert.equal(focusedStep(), step);
    assert.equal(document.activeElement === control, step < 0);
  });

  it("keeps an unsaved answer while the operator looks at Data", async () => {
    await show([LOOKUP, { ...waiting("row"), entries: [{ kind: "decision", id: "row", time: TIME, decision: RUN_DECISIONS["correct-value"] }] }]);
    const field = logs()?.querySelector<HTMLInputElement>('input:not([type="radio"]), textarea');
    assert.ok(field);
    const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(field, "10000002");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await choose("data");
    await choose("logs");
    assert.equal(field.isConnected, true);
    assert.equal(field.value, "10000002");
  });

  it("opens Logs for a linked step, a timeline step and a log search", async () => {
    await show([LOOKUP], { initialStepId: "lookup" });
    assertView("logs");
    await choose("data");
    const step = host.querySelector<HTMLElement>('nav[aria-label="Run timeline"] button');
    assert.ok(step);
    await act(async () => step.click());
    assertView("logs");
    await choose("data");
    const search = button("Search logs");
    assert.ok(search);
    await act(async () => search.click());
    assertView("logs");
  });

  it("opens Logs once when the dry-run preview is all a run has", async () => {
    await show([]);
    assertView("data");
    await show([], { trailingContent: "Dry-run preview" });
    assertView("logs");
    await choose("data");
    await show([], { trailingContent: "Dry-run preview", summary: { facts: [], ended: true } });
    assertView("data");
    await show([], { trailingContent: "Dry-run preview" }, "next");
    assertView("logs");
  });

  it.each<[string, readonly LogStep[], LogPanelBody["summary"]]>([
    ["key facts", [], { facts: [{ label: "Document", value: "T00000001" }], ended: true }],
    ["recorded steps", [LOOKUP], undefined],
  ])("stays on Data when a dry-run preview comes with %s", async (_content, steps, summary) => {
    await show(steps, { trailingContent: "Dry-run preview", summary });
    assertView("data");
  });

  it("disables the view controls and hides the values under a failed refresh without dropping them", async () => {
    await show([LOOKUP]);
    const shown = data();
    assert.ok(shown);
    assert.equal(shown.classList.contains("visible"), true);
    await show([LOOKUP], { cover: "Logs did not load" });
    assert.equal(toggle()?.disabled, true);
    const [item] = await openMenu();
    assert.equal(item?.getAttribute("aria-disabled"), "true");
    assert.equal(shown.isConnected && shown.classList.contains("visible"), false);
    assert.equal(shown.isConnected, true);
    await show([LOOKUP]);
    assertView("data");
    assert.equal(toggle()?.disabled, false);
    assert.equal(shown.isConnected && shown.classList.contains("visible"), true);
  });
});
