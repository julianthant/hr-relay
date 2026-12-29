// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, it, vi } from "vitest";
import { useRoute, type PopstateRouteHandler } from "../../../../src/dashboard/app/navigation/route-history-model.js";
import { parseRoute, routeToSearch } from "../../../../src/dashboard/app/navigation/url-state.js";
import { ViewNavigationProvider } from "../../../../src/dashboard/app/navigation/view-navigation.js";
import { parseViewRoute, useViewState, ViewRouteSchema } from "../../../../src/dashboard/app/navigation/view-route-model.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
const resetNavigationHarness = async () => { await act(async () => root?.unmount()); root = undefined; document.body.innerHTML = ""; vi.restoreAllMocks(); window.history.replaceState(null, "", "/"); };
function Controls() {
  const [tab, setTab] = useViewState("spreadsheetTab", "registered");
  const [stage, setStage] = useViewState("launchStage", "Input");
  const [query, setQuery] = useViewState("searchQuery", "", "replace");
  const [draft, setDraft] = useState("private employee draft");
  return createElement("div", null,
    createElement("output", null, `${tab}/${stage}/${query}/${draft}`),
    createElement("button", { onClick: () => { setTab("types"); setStage("Start"); } }, "Next"),
    createElement("button", { onClick: () => setQuery("exact run") }, "Find"),
    createElement("button", { onClick: () => setDraft("edited private draft") }, "Edit"));
}
async function mount() {
  function Harness() {
    const handler = useRef<PopstateRouteHandler | undefined>(undefined);
    const [route, setRoute] = useRoute(handler);
    return createElement(ViewNavigationProvider, { route, setRoute, children: createElement(Controls) });
  }
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(createElement(Harness)));
}
async function click(label: string) { const button = [...document.querySelectorAll("button")].find(node => node.textContent === label); assert.ok(button); await act(async () => button.click()); }
async function move(method: "back" | "forward") {
  await act(async () => { const popped = new Promise<void>(resolve => window.addEventListener("popstate", () => resolve(), { once: true })); window.history[method](); await popped; });
}
describe("view navigation", () => {
afterEach(resetNavigationHarness);

  const retiredView = {
    bumpScope: "dashboard",
    bumpSelection: ["workflow"],
    bumpReview: "review",
    preflightScope: "workflow",
    capabilitiesQuery: "search",
  };
  it("omits retired coordinates when writing dashboard links", () => {
    const search = routeToSearch({ start: false, view: { ...retiredView, spreadsheetTab: "types" } });
    assert.equal(new URLSearchParams(search).get("view"), '{"spreadsheetTab":"types"}');
  });
  it("opens saved dashboard links after stripping retired coordinates", () => {
    const savedLink = (view: object) => `?settings=spreadsheets&${new URLSearchParams({ view: JSON.stringify(view) })}`;
    assert.deepEqual(parseRoute(savedLink({ ...retiredView, spreadsheetTab: "types" })), {
      start: false, settings: "spreadsheets", view: { spreadsheetTab: "types" },
    });
    assert.equal(routeToSearch(parseRoute(savedLink(retiredView))), "?settings=spreadsheets");
    assert.equal(parseRoute(savedLink({ ...retiredView, spreadsheetTab: "unknown" })).viewInvalid, true);
    assert.equal(parseRoute(savedLink({ ...retiredView, unknown: true })).viewInvalid, true);
  });

  it("keeps a grouping it knows and refuses any other, like a bad sort", () => {
    for (const queueGroup of ["none", "started-by", "fact:Department"]) assert.deepEqual(parseViewRoute(JSON.stringify({ queueGroup })), { queueGroup });
    for (const queueGroup of ["time", "unknown", "fact:", 7]) assert.equal(parseViewRoute(JSON.stringify({ queueGroup, workflow: "person-lookup" })), null);
    assert.equal(parseViewRoute('{"queueSort":"unknown"}'), null);
    assert.equal(parseRoute(`?${new URLSearchParams({ view: JSON.stringify({ queueGroup: "time" }) })}`).viewInvalid, true);
  });

  it("round-trips only bounded navigation metadata and refuses corrupt/private payloads", () => {
    const route = { start: true, settings: "spreadsheets", view: ViewRouteSchema.parse({ spreadsheetTab: "types", launchStage: "Start", search: true, reviewPages: { "record-1": 1 }, launchRerun: { runId: "00000000-0000-4000-8000-000000000001", expectedVersion: 1 }, queueOpen: ["batch-1"] }) };
    assert.deepEqual(parseRoute(routeToSearch(route)), route);
    for (const raw of ['{"draft":"secret"}', '{"launchStage":"Unknown"}', '{"spreadsheetPage":-1}', "{", "x".repeat(16001)]) assert.equal(parseViewRoute(raw), null);
    assert.equal(parseRoute("?view=%7B").viewInvalid, true);
    assert.deepEqual(parseViewRoute(null), {});
  });
  it("writes one link for the same grouped Records filters and refuses mixed, single-value and typed-text selections", () => {
    const day = { month: "2026-12", from: "2026-12-21", to: "2026-12-21" };
    const saved = { ...day, workflowIds: ["person-lookup", "separations"], outcomes: ["cancelled", "pending"], sort: "person-asc" };
    const read = (dailyRecords: object) => parseViewRoute(JSON.stringify({ dailyRecords }));
    const link = (dailyRecords: object) => routeToSearch({ start: false, settings: "records", view: read(dailyRecords) ?? {} });
    const reversed = { ...saved, workflowIds: saved.workflowIds.toReversed(), outcomes: saved.outcomes.toReversed() };
    assert.deepEqual(parseRoute(link(reversed)), { start: false, settings: "records", view: { dailyRecords: saved } });
    assert.equal(link(reversed), link(saved));
    assert.deepEqual(read({ ...day, sort: "time-desc" }), { dailyRecords: day });
    const refused = [{ workflow: "person-lookup" }, { outcome: "pending" }, { workflowIds: ["separations"] }, { outcomes: [] },
      { outcomes: ["pending", "pending"] }, { sort: "person" }, { search: "Synthetic person" }];
    for (const change of refused) assert.equal(read({ ...saved, ...change }), null);
  });
  it("batches one gesture into one history entry, restores views, and retains private edits", async () => {
    await mount(); const push = vi.spyOn(window.history, "pushState");
    await click("Next"); assert.equal(push.mock.calls.length, 1);
    assert.match(document.querySelector("output")?.textContent ?? "", /types\/Start/);
    await click("Edit"); assert.doesNotMatch(location.search, /private|employee|draft/);
    await move("back"); assert.match(document.querySelector("output")?.textContent ?? "", /registered\/Input\/\/edited private draft/);
    await move("forward"); assert.match(document.querySelector("output")?.textContent ?? "", /types\/Start\/\/edited private draft/);
    assert.equal(push.mock.calls.length, 1, "traversal must not create another entry");
  });
  it("replaces typed search state without adding a character-by-character history trail", async () => {
    await mount(); await click("Next"); const push = vi.spyOn(window.history, "pushState");
    await click("Find"); assert.equal(push.mock.calls.length, 0);
    assert.equal(parseRoute(location.search).view?.searchQuery, "exact run");
    await move("back"); assert.match(document.querySelector("output")?.textContent ?? "", /registered\/Input\/\//);
  });

});
