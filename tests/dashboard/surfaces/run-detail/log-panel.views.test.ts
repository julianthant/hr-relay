// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { LogPanel, type LogPanelBody } from "../../../../src/dashboard/surfaces/run-detail/log-panel.js";
import type { LogStep } from "../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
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
  vi.unstubAllGlobals();
});

describe("the Data and Logs views", () => {
  it("opens an ordinary run on its recorded values, directly below the timeline", async () => {
    await show([LOOKUP], { summary: { facts: [{ label: "Document", value: "T00000001" }], ended: true } });
    assertView("data");
    assert.equal(host.querySelector('nav[aria-label="Run timeline"]')?.nextElementSibling?.contains(data()), true);
    assert.equal(toggle()?.closest("header") !== null, true);
    assert.equal(toggle()?.nextElementSibling === button("Search logs"), true);
    const terms = [...data()?.querySelectorAll("dl > div") ?? []].map(row => [row.querySelector("dt")?.textContent, row.querySelector("dd")?.textContent]);
    assert.deepEqual(terms, [["Document", "T00000001"], ["EID", "10000001"]]);
    assert.doesNotMatch(data()?.textContent ?? "", /Opened the search page/u);
  });

  it.each([[false, "No data recorded yet"], [true, "No data recorded"]])("says so when a run has recorded nothing, ended %s", async (ended, title) => {
    await show([], { summary: { facts: [], ended } });
    assert.equal(data()?.textContent, title);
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
    const open = button("Open decision");
    assert.ok(open);
    await act(async () => open.click());
    assertView("logs");
    assert.equal(button("Open decision") === undefined, true);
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

  it.each<[string, readonly LogStep[], "data" | "logs"]>([
    ["is answered elsewhere", [LOOKUP, { ...waiting("save"), entries: [
      { kind: "decision", id: "save", time: TIME, decision: { title: "Termination saved", state: "recorded" } },
    ] }], "data"],
    ["is followed by another", [LOOKUP, waiting("save"), waiting("next-save")], "logs"],
  ])("keeps focus in the run when the decision behind a focused Open decision %s", async (_change, steps, expected) => {
    await show([LOOKUP, waiting("save")]);
    await choose("data");
    const open = button("Open decision");
    assert.ok(open);
    open.focus();
    assert.equal(document.activeElement === open, true);
    await show(steps);
    assertView(expected);
    assert.equal(open.isConnected, false);
    assert.equal(document.activeElement?.getAttribute("aria-label"), "Selected run logs");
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
