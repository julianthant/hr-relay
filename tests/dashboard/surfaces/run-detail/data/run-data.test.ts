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
const requested = () => fetchAuthenticatedResource.mock.calls.map(([url]) => String(url).replace("/artifacts/v1/", ""));
function logs() {
  const region = host.querySelector<HTMLElement>('[role="region"][aria-label="Run logs"]');
  assert.ok(region);
  return region;
}
const logImages = () => [...logs().querySelectorAll("img")].map(node => node.getAttribute("src"));
const loadingInLogs = () => logs().querySelectorAll('[aria-label="Loading screenshot"]').length;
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

  it("keeps the time under Before and After submit when the step also holds an ordinary screenshot", async () => {
    await show([{ ...SAVED, entries: [captureEntry("open", shot("open", "09:10:55", { boundary: "step" })), ...SAVED.entries] }]);
    assert.deepEqual([...data().querySelectorAll("figcaption")].map(node => node.textContent), ["09:10:55", "Before submit09:11:01", "After submit09:11:09"]);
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

  it("names screenshots of the same second apart in Data, the viewer and Logs, and leaves the others alone", async () => {
    const second = "09:11:01";
    const plain = { system: undefined, boundary: "step" } as const;
    await show([{ ...LOOKUP, entries: [captureEntry("log-1", shot("search", second, plain)), captureEntry("log-2", shot("result", second, plain))] },
      { ...SAVED, entries: [captureEntry("log-3", shot("page", second, plain)), ...SAVED.entries] }]);
    const named = [`${second}, Browser 1 of 3`, `${second}, Browser 2 of 3`, `${second}, Browser 3 of 3`, `${second}, UCPath Before submit`, "09:11:09"];
    assert.deepEqual(times(), named);
    await click(enlarge(named[2]));
    assert.deepEqual([...document.querySelectorAll('[aria-label="Capture selection"] button')].map(node => node.getAttribute("aria-label")), [
      `Capture Browser 3 of 3, captured at ${second}`, `UCPath Before submit, captured at ${second}`, "UCPath After submit, captured at 09:11:09",
    ]);
    await click(button("Close"));
    await settleFocus();
    await click(button("View logs"));
    for (const name of named) assert.ok(button(`Enlarge screenshot captured at ${name}`, logs()));
  });

  it("returns focus to Run data when the open step loses its screenshots", async () => {
    await show([LOOKUP]);
    await click(enlarge("09:10:01"));
    await show([{ ...LOOKUP, entries: LOOKUP.entries.slice(0, 1) }]);
    await settleFocus();
    assert.equal(document.querySelector('[role="dialog"]') === null, true);
    assert.equal(document.activeElement === data(), true);
  });

  it.each([["Data", data], ["Logs", logs]] as const)("returns focus to the run panel instead of a %s screenshot a failed refresh hides, and to the screenshot once it recovers", async (view, region) => {
    const styles = document.createElement("style");
    styles.textContent = ".invisible { visibility: hidden; } .visible { visibility: visible; }";
    document.body.append(styles);
    await show([LOOKUP]);
    if (view === "Logs") await click(button("View logs"));
    const opener = button("Enlarge screenshot captured at 09:10:01", region());
    const closeAfter = async (...bodies: readonly LogPanelBody[]) => {
      await click(opener);
      for (const body of bodies) await show([LOOKUP], body);
      assert.ok(document.querySelector('[role="dialog"]'));
      await click(button("Close"));
      await settleFocus();
      assert.equal(opener.isConnected, true);
    };
    await closeAfter({ cover: "Could not load logs" });
    assert.equal(document.activeElement?.getAttribute("aria-label"), "Selected run logs");
    await show([LOOKUP], {});
    await closeAfter({ cover: "Could not load logs" }, {});
    assert.equal(document.activeElement === opener, true);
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
    assert.equal(reads("before"), 0);
    const far = enlarge("09:11:01");
    assert.equal(far.querySelector("img") === null, true);
    assert.ok(far.querySelector('[aria-label="Loading screenshot"]'));
    assert.equal(enlarge("09:10:01").querySelector("img")?.getAttribute("src"), "blob:/artifacts/v1/person");
    far.focus();
    top = VIEW + 500;
    await act(async () => { data().dispatchEvent(new Event("scroll")); });
    assert.equal(reads("before"), 1);
    assert.equal(far.querySelector("img")?.getAttribute("src"), "blob:/artifacts/v1/before");
    assert.equal(document.activeElement === far, true);
    top = 5_000;
    await act(async () => { data().dispatchEvent(new Event("scroll")); });
    assert.equal(far.querySelector("img")?.getAttribute("src"), "blob:/artifacts/v1/before");
  });
});

describe("Logs screenshots while Data shows", () => {
  it("reads each screenshot once for Data, again when Logs first shows, and keeps the Logs images after that", async () => {
    const release = vi.fn();
    fetchAuthenticatedResource.mockImplementation(async (url: string) => ({ url: `blob:${url}`, release }));
    await show([LOOKUP, SAVED]);
    assert.deepEqual(requested(), ["person", "before", "after"]);
    assert.deepEqual([logImages(), loadingInLogs()], [[], 3]);
    await click(button("View logs"));
    assert.deepEqual(requested().slice(3), ["person", "before", "after"]);
    assert.deepEqual(logImages(), ["blob:/artifacts/v1/person", "blob:/artifacts/v1/before", "blob:/artifacts/v1/after"]);
    assert.equal(release.mock.calls.length, 3);
    const kept = logs().querySelector("img");
    await click(button("View data"));
    assert.deepEqual(requested().slice(6), ["person", "before", "after"]);
    assert.equal(data().querySelectorAll("img").length, 3);
    await click(button("View logs"));
    assert.equal(requested().length, 9);
    assert.equal(release.mock.calls.length, 6);
    assert.equal(kept !== null && logs().querySelector("img") === kept, true);
  });

  it("holds back a screenshot that arrives while Data shows until Logs shows", async () => {
    await show([LOOKUP]);
    await click(button("View logs"));
    await click(button("View data"));
    await show([LOOKUP, SAVED]);
    assert.deepEqual(requested(), ["person", "person", "person", "before", "after"]);
    assert.deepEqual([logImages(), loadingInLogs()], [["blob:/artifacts/v1/person"], 2]);
    await click(button("View logs"));
    assert.deepEqual(requested().slice(5), ["before", "after"]);
    assert.equal(loadingInLogs(), 0);
  });

  it.each(["loads", "is refused"])("cancels a Logs read when Data shows and ignores one that %s late", async outcome => {
    await show([LOOKUP]);
    const late = Promise.withResolvers<{ url: string; release: () => void }>();
    fetchAuthenticatedResource.mockReturnValueOnce(late.promise);
    await click(button("View logs"));
    const signal: unknown = fetchAuthenticatedResource.mock.calls[1][1];
    assert.ok(signal instanceof AbortSignal);
    assert.equal(signal.aborted, false);
    await click(button("View data"));
    assert.equal(signal.aborted, true);
    const release = vi.fn();
    await act(async () => {
      if (outcome === "loads") late.resolve({ url: "blob:late", release });
      else late.reject(new Error("late refusal"));
    });
    assert.equal(release.mock.calls.length, outcome === "loads" ? 1 : 0);
    assert.deepEqual([logImages(), loadingInLogs()], [[], 1]);
    assert.deepEqual(requested(), ["person", "person", "person"]);
    await click(button("View logs"));
    assert.equal(requested().length, 4);
    assert.deepEqual(logImages(), ["blob:/artifacts/v1/person"]);
  });

  it("keeps a refused Logs screenshot and its Retry across Data without reading it again", async () => {
    fetchAuthenticatedResource.mockRejectedValue(new Error("refused"));
    await show([LOOKUP]);
    assert.deepEqual([requested().length, loadingInLogs()], [1, 1]);
    await click(button("View logs"));
    const refusal = logs().querySelector('[role="alert"]');
    assert.match(refusal?.textContent ?? "", /Could not load screenshot/u);
    await click(button("View data"));
    await click(button("View logs"));
    assert.equal(requested().length, 3);
    assert.equal(refusal !== null && logs().querySelector('[role="alert"]') === refusal, true);
    fetchAuthenticatedResource.mockImplementation(async (url: string) => ({ url: `blob:${url}`, release: () => undefined }));
    await click(button("Retry", logs()));
    assert.equal(requested().length, 4);
    assert.deepEqual(logImages(), ["blob:/artifacts/v1/person"]);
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

  it.each([
    ["the rows share a number", { ...ROSTER_B, rowNumber: 12, label: '"Roster B" · People · Row 12' }],
    ["a row has no number", { ...ROSTER_B, rowNumber: undefined, label: '"Roster B" · People' }],
  ])("keeps the full name beside each narrow value when %s", async (_case, second) => {
    await showBehindChoice([choiceStep(onboardingRosterChoice([ROSTER_A, second]).choice)]);
    assert.deepEqual([...data().querySelectorAll("td[data-label]")].map(cell => cell.getAttribute("data-label")), [ROSTER_A.label, second.label]);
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
