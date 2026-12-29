// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import type { DashboardClient } from "../../../../../src/dashboard/client/index.js";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { DashboardClientProvider } from "../../../../../src/dashboard/state/client-context.js";
import { LogPanel, type LogPanelBody } from "../../../../../src/dashboard/surfaces/run-detail/log-panel.js";
import type { LogScreenshot, LogStep } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { workbookReferenceLogDecision, type WorkbookReferenceChoice } from "../../../../../src/dashboard/surfaces/run-detail/logs/workbook-write-model.js";
import { ROSTER_A, ROSTER_B } from "../../../../support/fixtures/dashboard/roster-conflict-choice.js";
import { RUN_DECISIONS } from "../../../../support/fixtures/dashboard/run-panel-story-fixtures.js";
import { onboardingRosterChoice, workbookReferenceChoice } from "../../../../support/fixtures/workbook-reference-choice.js";

const TIME = "09:10:00";
const VIEW = 700;
const shot = (name: string, time: string, extra: Partial<LogScreenshot> = {}): LogScreenshot => (
  { src: `/artifacts/v1/${name}`, alt: `${name} page`, time, width: 850, height: 300, kind: "browser", system: "UCPath", ...extra });
const captureEntry = (id: string, ...screenshots: readonly LogScreenshot[]): LogStep["entries"][number] => (
  { kind: "decision", id, time: TIME, decision: { title: "Screenshot", state: "recorded", screenshots } });
const LOOKUP: LogStep = { id: "lookup", title: "Find the person", system: "UCPath", time: TIME, entries: [
  { kind: "fields", id: "found", fields: [{ id: "eid", time: TIME, kind: "read", label: "EID", value: "10000001" }] },
  captureEntry("lookup-capture", shot("person", "09:10:01")),
] };
const SAVED: LogStep = { id: "saved", title: "Save the termination", system: "UCPath", time: TIME, entries: [
  captureEntry("before", shot("before", "09:11:01", { kind: "form", label: "Before submit", boundary: "before-submit" })),
  captureEntry("after", shot("after", "09:11:09", { label: "After submit", boundary: "after-submit" })),
] };
const WAITING: LogStep = { id: "waiting", title: "Confirm the save", time: TIME, entries: [
  { kind: "decision", id: "waiting", time: TIME, decision: RUN_DECISIONS["write-parked"] },
] };
const choiceStep = (choice: WorkbookReferenceChoice, entries: LogStep["entries"] = []): LogStep => ({ id: "roster", title: "Read and validate hire data", time: TIME,
  entries: [...entries, { kind: "decision", id: "roster-choice", time: TIME, decision: workbookReferenceLogDecision(choice) }] });

let host: HTMLElement;
let root: Root;
const fetchAuthenticatedResource = vi.fn();
const client = { fetchAuthenticatedResource } as unknown as DashboardClient;
const show = (steps: readonly LogStep[], body?: LogPanelBody, key = "run") => act(async () => root.render(
  createElement(DashboardClientProvider, { client, children: createElement(TooltipProvider, null,
    createElement(LogPanel, { key, title: "Alex Morgan", steps, timeline: [], body })) }),
));
function data() {
  const region = host.querySelector<HTMLElement>('[role="region"][aria-label="Run data"]');
  assert.ok(region);
  return region;
}
function button(name: string, scope: ParentNode = document) {
  const match = [...scope.querySelectorAll("button")].find(node => (node.getAttribute("aria-label") ?? node.textContent) === name);
  assert.ok(match, `missing button: ${name}`);
  return match;
}
const enlarge = (time: string) => button(`Enlarge screenshot captured at ${time}`, data());
const click = (node: HTMLElement) => act(async () => { node.click(); });
const settleFocus = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const times = () => [...data().querySelectorAll("figure button.log-capture-open")]
  .map(node => node.getAttribute("aria-label")?.replace("Enlarge screenshot captured at ", ""));
const reads = (name: string) => fetchAuthenticatedResource.mock.calls.filter(([url]) => url === `/artifacts/v1/${name}`).length;
const comparedLines = () => [...data().querySelectorAll("tbody tr")].map(row => [...row.querySelectorAll("th, td")].map(cell => cell.textContent));
async function showBehindChoice(steps: readonly LogStep[]) {
  await show(steps);
  await click(button("View data"));
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.scrollTo = () => undefined;
  fetchAuthenticatedResource.mockReset();
  fetchAuthenticatedResource.mockImplementation(async (url: string) => ({ url: `blob:${url}`, release: () => undefined }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("screenshots in the Data view", () => {
  it("shows each step's screenshots under its values and in the same card", async () => {
    await show([LOOKUP, SAVED]);
    const cards = [...data().querySelectorAll("h3")].map(heading => {
      const card = heading.parentElement?.parentElement;
      return [heading.textContent, card?.querySelectorAll("dl").length, card?.querySelectorAll("figure").length];
    });
    assert.deepEqual(cards, [["Find the person", 1, 1], ["Save the termination", 0, 2]]);
    assert.deepEqual(times(), ["09:10:01", "09:11:01", "09:11:09"]);
    assert.deepEqual([...data().querySelectorAll("figcaption")].map(node => node.textContent), ["09:10:01", "Before submit09:11:01", "After submit09:11:09"]);
    assert.equal(data().querySelector("img")?.getAttribute("src"), "blob:/artifacts/v1/person");
  });

  it("shows a run whose only record is a screenshot and draws no group without one", async () => {
    await show([{ ...LOOKUP, entries: LOOKUP.entries.slice(1) }], { summary: { facts: [], ended: true } });
    assert.deepEqual(times(), ["09:10:01"]);
    assert.doesNotMatch(data().textContent ?? "", /No data recorded/u);
    await show([{ ...LOOKUP, entries: LOOKUP.entries.slice(0, 1) }]);
    assert.equal(data().querySelector('[aria-label="Screenshots"]') === null, true);
  });

  it("opens the Logs viewer over one step's screenshots and returns focus to the opener", async () => {
    await show([LOOKUP, SAVED]);
    const opener = enlarge("09:11:01");
    opener.focus();
    await click(opener);
    assert.equal(document.querySelectorAll('[aria-label="Capture selection"] button').length, 2);
    assert.equal(document.querySelector(".log-viewer-image")?.getAttribute("alt"), "before page");
    await click(button("Close"));
    await settleFocus();
    assert.equal(document.querySelector('[role="dialog"]') === null, true);
    assert.equal(document.activeElement === opener, true);
  });

  it("opens the chosen capture of an unchanged page and stays on it when an earlier one goes away", async () => {
    const same = (logId: string, time: string, extra: Partial<LogScreenshot> = {}) => captureEntry(logId, shot("same", time, { logId, ...extra }));
    const before = same("log-2", "09:11:01", { label: "Before submit", boundary: "before-submit" });
    const after = same("log-3", "09:11:09", { label: "After submit", boundary: "after-submit" });
    const pressed = () => document.querySelector('[aria-label="Capture selection"] [aria-pressed="true"] span:last-child')?.textContent;
    await show([{ ...SAVED, entries: [same("log-1", "09:10:55", { boundary: "step" }), before, after] }]);
    assert.deepEqual(times(), ["09:10:55", "09:11:01", "09:11:09"]);
    const opener = enlarge("09:11:01");
    await click(opener);
    assert.equal(pressed(), "Before submit");
    await show([{ ...SAVED, entries: [before, after] }]);
    assert.equal(pressed(), "Before submit");
    await click(button("Close"));
    await settleFocus();
    assert.equal(document.activeElement === opener, true);
    assert.equal(document.activeElement?.getAttribute("aria-label"), "Enlarge screenshot captured at 09:11:01");
  });

  it("returns focus to Run data when the open step loses its screenshots", async () => {
    await show([LOOKUP]);
    await click(enlarge("09:10:01"));
    await show([{ ...LOOKUP, entries: LOOKUP.entries.slice(0, 1) }]);
    await settleFocus();
    assert.equal(document.querySelector('[role="dialog"]') === null, true);
    assert.equal(document.activeElement === data(), true);
  });

  it("keeps focus in the run when a decision replaces Data under an open screenshot", async () => {
    await show([LOOKUP]);
    await click(enlarge("09:10:01"));
    await show([LOOKUP, WAITING]);
    await settleFocus();
    assert.equal(document.querySelector('[role="dialog"]') === null, true);
    assert.equal(document.activeElement?.getAttribute("aria-label"), "Selected run logs");
  });

  it("drops the previous run's screenshots and open viewer when another run is selected", async () => {
    await show([LOOKUP]);
    await click(enlarge("09:10:01"));
    await show([SAVED], undefined, "next");
    assert.equal(document.querySelector('[role="dialog"]') === null, true);
    assert.deepEqual(times(), ["09:11:01", "09:11:09"]);
  });

  it("says a refused screenshot did not load and reads it again on Retry", async () => {
    fetchAuthenticatedResource.mockRejectedValue(new Error("refused"));
    await show([LOOKUP]);
    assert.match(data().querySelector('[role="alert"]')?.textContent ?? "", /Could not load screenshot/u);
    assert.equal(data().querySelector("dd")?.textContent, "10000001");
    fetchAuthenticatedResource.mockImplementation(async (url: string) => ({ url: `blob:${url}`, release: () => undefined }));
    await click(button("Retry", data()));
    assert.equal(data().querySelector('[role="alert"]') === null, true);
    assert.equal(data().querySelector("img")?.getAttribute("src"), "blob:/artifacts/v1/person");
  });

  it("reads a far screenshot only once its step comes near, and keeps its button in the Tab order", async () => {
    let top = 5_000;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute("role") === "region") return new DOMRect(0, 0, 800, VIEW);
      return new DOMRect(0, this.querySelector('[aria-label$="09:11:01"]') ? top : 0, 800, 200);
    });
    await show([LOOKUP, SAVED]);
    const before = reads("before");
    const far = enlarge("09:11:01");
    assert.equal(far.querySelector("img") === null, true);
    assert.ok(far.querySelector('[aria-label="Loading screenshot"]'));
    assert.equal(enlarge("09:10:01").querySelector("img")?.getAttribute("src"), "blob:/artifacts/v1/person");
    far.focus();
    top = VIEW + 500;
    await act(async () => { data().dispatchEvent(new Event("scroll")); });
    assert.equal(reads("before"), before + 1);
    assert.equal(far.querySelector("img")?.getAttribute("src"), "blob:/artifacts/v1/before");
    assert.equal(document.activeElement === far, true);
    top = 5_000;
    await act(async () => { data().dispatchEvent(new Event("scroll")); });
    assert.equal(far.querySelector("img")?.getAttribute("src"), "blob:/artifacts/v1/before");
  });
});

describe("saved roster rows in the Data view", () => {
  it("compares only the values that differ, between the step's recorded fields and its screenshots, with nothing to press", async () => {
    const { choice } = onboardingRosterChoice([{ ...ROSTER_A, eid: "10000009" }, ROSTER_B]);
    await showBehindChoice([choiceStep(choice, LOOKUP.entries)]);
    assert.deepEqual([...data().querySelectorAll("h3")].map(heading => heading.textContent), ["Read and validate hire data"]);
    assert.deepEqual([...data().querySelectorAll("dl, table, figure")].map(node => node.tagName), ["DL", "TABLE", "FIGURE"]);
    assert.deepEqual(comparedLines(), [
      ["Row", ROSTER_A.label, ROSTER_B.label],
      ["Legal name", `${ROSTER_A.legalName} (differs)`, `${ROSTER_B.legalName} (differs)`],
      ["Employee ID", "Filled (differs)", "—No value (differs)"],
    ]);
    assert.deepEqual([...data().querySelectorAll("td[data-label]")].map(cell => cell.getAttribute("data-label")), ["Row 12", "Row 8", "Row 12", "Row 8"]);
    assert.doesNotMatch(data().textContent ?? "", /10000009|Sample lived name|sample\.hire@example\.test/u);
    assert.equal(data().querySelectorAll("table :is(button, input, a, [role], [tabindex])").length, 0);
  });

  it("follows the saved rows when a source changes, then says nothing is recorded once no comparison is served", async () => {
    await showBehindChoice([choiceStep(onboardingRosterChoice().choice)]);
    const { choice } = onboardingRosterChoice([ROSTER_A, { ...ROSTER_B, version: 8, legalName: "Sample hire, third spelling" }]);
    await show([choiceStep(choice)]);
    assert.deepEqual(comparedLines().at(-1), ["Legal name", `${ROSTER_A.legalName} (differs)`, "Sample hire, third spelling (differs)"]);
    await show([choiceStep({ ...choice, resolution: { state: "unavailable", code: "WORKBOOK_ROW_CHOICE_UNAVAILABLE", candidates: [] } })]);
    assert.equal(data().textContent, "No data recorded yet");
  });

  it("drops the previous run's rows and keeps the empty state for a choice that is not an Onboarding roster", async () => {
    await showBehindChoice([choiceStep(onboardingRosterChoice().choice)]);
    assert.equal(data().querySelectorAll("table").length, 1);
    await show([choiceStep(workbookReferenceChoice().choice)], undefined, "next");
    await click(button("View data"));
    assert.equal(data().textContent, "No data recorded yet");
  });
});
