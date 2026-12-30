// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import type { DashboardClient } from "../../../../../src/dashboard/client/index.js";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { DashboardClientProvider } from "../../../../../src/dashboard/state/client-context.js";
import { LogPanel, type LogPanelBody } from "../../../../../src/dashboard/surfaces/run-detail/log-panel.js";
import type { LogScreenshot, LogStep } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { RUN_DECISIONS } from "../../../../support/fixtures/dashboard/run-panel-story-fixtures.js";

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

let host: HTMLElement;
let root: Root;
const fetchAuthenticatedResource = vi.fn();
const client = { fetchAuthenticatedResource } as unknown as DashboardClient;
const panel = (steps: readonly LogStep[], body?: LogPanelBody, key = "run") => createElement(DashboardClientProvider, { client,
  children: createElement(TooltipProvider, null, createElement(LogPanel, { key, title: "Alex Morgan", steps, timeline: [], body })) });
const show = (...run: Parameters<typeof panel>) => act(async () => root.render(panel(...run)));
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
const placeSaved = (top: () => number) => vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
  if (this.getAttribute("role") === "region") return new DOMRect(0, 0, 800, VIEW);
  return new DOMRect(0, this.querySelector('[aria-label$="09:11:01"]') ? top() : 0, 800, 200);
});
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
    assert.doesNotMatch(data().textContent ?? "", /No data to show/u);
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
    placeSaved(() => top);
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
  it("reads each screenshot once for Data and once when Logs first shows, and keeps both sets of images after that", async () => {
    const release = vi.fn();
    fetchAuthenticatedResource.mockImplementation(async (url: string) => ({ url: `blob:${url}`, release }));
    await show([LOOKUP, SAVED]);
    assert.deepEqual(requested(), ["person", "before", "after"]);
    assert.deepEqual([logImages(), loadingInLogs()], [[], 3]);
    await click(button("View logs"));
    assert.deepEqual(requested().slice(3), ["person", "before", "after"]);
    assert.deepEqual(logImages(), ["blob:/artifacts/v1/person", "blob:/artifacts/v1/before", "blob:/artifacts/v1/after"]);
    assert.equal(release.mock.calls.length, 0);
    const kept = logs().querySelector("img");
    await click(button("View data"));
    assert.equal(requested().length, 6);
    assert.deepEqual([...data().querySelectorAll("img")].map(node => node.getAttribute("src")),
      ["blob:/artifacts/v1/person", "blob:/artifacts/v1/before", "blob:/artifacts/v1/after"]);
    await click(button("View logs"));
    assert.equal(requested().length, 6);
    assert.equal(release.mock.calls.length, 0);
    assert.equal(kept !== null && logs().querySelector("img") === kept, true);
  });

  it("holds back a screenshot that arrives while Data shows until Logs shows", async () => {
    await show([LOOKUP]);
    await click(button("View logs"));
    await click(button("View data"));
    await show([LOOKUP, SAVED]);
    assert.deepEqual(requested(), ["person", "person", "before", "after"]);
    assert.deepEqual([logImages(), loadingInLogs()], [["blob:/artifacts/v1/person"], 2]);
    await click(button("View logs"));
    assert.deepEqual(requested().slice(4), ["before", "after"]);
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
    assert.deepEqual(requested(), ["person", "person"]);
    await click(button("View logs"));
    assert.equal(requested().length, 3);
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

describe("Data kept while Logs shows", () => {
  const opened: string[] = [];
  const released: string[] = [];

  beforeEach(() => {
    opened.length = 0;
    released.length = 0;
    fetchAuthenticatedResource.mockImplementation(async (source: string) => {
      const url = `blob:${source}#${opened.length}`;
      opened.push(url);
      return { url, release: () => released.push(url) };
    });
  });

  it("returns to the same place with every loaded screenshot and no new read", async () => {
    let top = 5_000;
    placeSaved(() => top);
    await show([LOOKUP, SAVED]);
    data().scrollTop = 900;
    top = VIEW + 500;
    await act(async () => { data().dispatchEvent(new Event("scroll")); });
    assert.deepEqual(requested(), ["person", "before", "after"]);
    const images = () => [...data().querySelectorAll("img")].map(node => node.getAttribute("src"));
    const loaded = images();
    assert.equal(loaded.length, 3);
    await click(button("View logs"));
    await click(button("View data"));
    assert.equal(data().scrollTop, 900);
    assert.deepEqual(images(), loaded);
    await click(button("View logs"));
    top = 5_000;
    await click(button("View data"));
    await show([LOOKUP, { ...SAVED }]);
    assert.deepEqual(images(), loaded.slice(0, 1));
    top = VIEW + 500;
    await act(async () => { data().dispatchEvent(new Event("scroll")); });
    assert.deepEqual(images(), loaded);
    assert.deepEqual([requested().length, released.length], [6, 0]);
  });

  it("starts no read for a screenshot that never came near Data before the switch", async () => {
    placeSaved(() => 5_000);
    await show([LOOKUP, SAVED]);
    await click(button("View logs"));
    assert.deepEqual(requested(), ["person", "person", "before", "after"]);
    await click(button("View data"));
    assert.equal(requested().length, 4);
    assert.equal(enlarge("09:11:01").querySelector("img") === null, true);
  });

  it("reads nothing again on return under StrictMode", async () => {
    await act(async () => root.render(createElement(StrictMode, null, panel([LOOKUP]))));
    await click(button("View logs"));
    const before = requested().length;
    await click(button("View data"));
    assert.equal(requested().length, before);
    assert.match(data().querySelector("img")?.getAttribute("src") ?? "", /^blob:/u);
  });

  it("keeps one image for each capture of an unchanged page", async () => {
    await show([{ ...LOOKUP, entries: [
      captureEntry("first", shot("same", "09:10:01", { logId: "first" })), captureEntry("second", shot("same", "09:10:05", { logId: "second" })),
    ] }]);
    await click(button("View logs"));
    assert.deepEqual(requested(), ["same", "same", "same", "same"]);
    await click(button("View data"));
    assert.equal(requested().length, 4);
    assert.equal(new Set([...data().querySelectorAll("img")].map(node => node.getAttribute("src"))).size, 2);
    assert.deepEqual(released, []);
  });

  const CHANGES: readonly (readonly [string, () => Promise<void>])[] = [
    ["another run opens", () => show([{ ...LOOKUP, entries: LOOKUP.entries.slice(0, 1) }], undefined, "next")],
    ["the run closes", () => act(async () => root.render(null))],
    ["the run loses its screenshots", () => show([{ ...LOOKUP, entries: LOOKUP.entries.slice(0, 1) }])],
    ["a message replaces the run", () => show([LOOKUP, SAVED], { content: "Could not load logs" })],
  ];
  it.each(CHANGES.flatMap(([change, apply]) => (["Data", "Logs"] as const).map(view => [change, view, apply] as const)))(
    "releases every screenshot once when %s while %s shows", async (_change, view, apply) => {
      await show([LOOKUP, SAVED]);
      await click(button("View logs"));
      if (view === "Data") await click(button("View data"));
      assert.deepEqual([opened.length, released.length], [6, 0]);
      await apply();
      assert.deepEqual(released.toSorted(), opened.toSorted());
    });

  it("releases only the screenshots a run loses while Logs shows", async () => {
    await show([LOOKUP, SAVED]);
    await click(button("View logs"));
    await show([LOOKUP]);
    assert.deepEqual(released.toSorted(), opened.filter(url => !url.includes("person")).toSorted());
    await click(button("View data"));
    assert.equal(requested().length, 6);
    assert.deepEqual(times(), ["09:10:01"]);
  });

  it("downloads a kept screenshot again when Retry follows a broken image", async () => {
    await show([LOOKUP]);
    await click(button("View logs"));
    await click(button("View data"));
    assert.equal(requested().length, 2);
    const image = data().querySelector("img");
    assert.ok(image);
    await act(async () => { image.dispatchEvent(new Event("error")); });
    await click(button("Retry", data()));
    assert.equal(requested().length, 3);
    assert.deepEqual(released, [opened[0]]);
    assert.equal(data().querySelector("img")?.getAttribute("src"), opened[2]);
  });

  it("closes an open screenshot when a decision opens Logs, and reads nothing on return", async () => {
    await show([LOOKUP]);
    await click(enlarge("09:10:01"));
    await show([LOOKUP, { ...WAITING, entries: [captureEntry("again", shot("person", "09:10:01")), ...WAITING.entries] }]);
    assert.equal(document.querySelector('[role="dialog"]') === null, true);
    const before = requested().length;
    await click(button("View data"));
    assert.equal(requested().length, before);
    assert.deepEqual([...data().querySelectorAll("img")].map(node => node.getAttribute("src")), [opened[0], "/logs-preview/ucpath-form.svg"]);
    assert.deepEqual(released, [opened[1]]);
  });
});
