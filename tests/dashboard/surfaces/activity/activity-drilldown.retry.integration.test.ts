// @vitest-environment jsdom
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { ViewNavigationContext, type ViewRoute } from "../../../../src/dashboard/app/navigation/view-route-model.js";
import { httpError } from "../../../../src/dashboard/client/errors.js";
import type { ActivityClient } from "../../../../src/dashboard/state/activity-wiring-adapter.js";
import { dropKeptResults } from "../../../../src/dashboard/state/async-resource.js";
import { ActivityReport } from "../../../../src/dashboard/surfaces/activity/activity.js";
import { activityRangeValue } from "../../../../src/dashboard/surfaces/activity/activity-model.js";
import { QueueSurfaceWireSchema } from "../../../../src/models/dashboard/projection.js";
import { RunDetailSectionResponseSchema, RunDetailWireSchema } from "../../../../src/models/dashboard/run-detail.js";
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import { FIXTURE_DAY_WIRE, FIXTURE_IDS, FIXTURE_RUN_DETAILS } from "../../../support/fixtures/dashboard/fixture-day.js";
import { browseResult, changeRunData, clientOf, selection } from "../../../support/helpers/dashboard/activity-wiring-fixtures.js";

type Population = ReturnType<typeof selection>;
type BrowseReply = Awaited<ReturnType<ActivityClient["readActivityPopulation"]>>;
const runs = { metric: "completed", page: 0 } as const;
const logsSelector = 'section[aria-label="Selected run logs"]';
const loadingSelector = '[aria-label="Loading Analytics runs"][aria-busy="true"]';
const headingSelector = '[aria-label="Analytics runs"] > h2';
const resultsSelector = 'section[aria-label="Analytics results"]';
const served = { fixture: "served" } as const;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => vi.unstubAllGlobals());
function mountReport(client: ActivityClient, selected: Population, initial: ViewRoute["activityBrowse"] = runs) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  function Report() {
    const [view, setView] = useState<ViewRoute>({ activityBrowse: initial });
    return createElement(ViewNavigationContext.Provider, { value: {
      view, start: false, setStart() {}, update: patch => setView(current => ({ ...current, ...patch })),
    } }, createElement(ActivityReport, {
      client, range: activityRangeValue(selected.report), today: selected.report.to, onRange() {}, workflowSources: served,
    }));
  }
  return {
    host,
    render: () => act(async () => root.render(createElement(Report))),
    dispose: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

it.each([
  "success", "repeated refusal", "moved focus", "temporary toolbar", "surviving toolbar", "retry during refresh",
] as const)("keeps Analytics population Retry mounted during an isolated reset: %s", async outcome => {
  const selected = selection([{ status: "done" }]);
  const client = clientOf(selected);
  const reply = Promise.withResolvers<Population>();
  const population = vi.mocked(client.activityPopulation);
  const read = vi.mocked(client.readActivityPopulation);
  const browse = Promise.withResolvers<BrowseReply>();
  if (outcome === "temporary toolbar") read.mockReturnValueOnce(browse.promise);
  population.mockRejectedValueOnce(new Error("synthetic initial refusal")).mockReturnValueOnce(reply.promise);
  const { host, render, dispose } = mountReport(client, selected, outcome === "surviving toolbar" ? null : runs);
  const outside = document.body.appendChild(document.createElement("button"));
  try {
    await render();
    const retry = button(host, "Retry");
    const alert = host.querySelector('[role="alert"]');
    const results = host.querySelector(resultsSelector);
    assert.ok(alert && results);
    retry.focus();
    await act(async () => dropKeptResults(client));
    assert.equal(population.mock.calls.length, 2);
    assert.equal(read.mock.calls.length, 0);
    assert.equal(document.activeElement === retry, true);
    assert.equal(host.querySelector('[role="alert"]') === alert, true);
    if (outcome === "repeated refusal") {
      await act(async () => reply.reject(new Error("synthetic reset refusal")));
      assert.equal(button(host, "Retry") === retry, true);
      assert.equal(document.activeElement === retry, true);
      return;
    }
    if (outcome === "retry during refresh") {
      await act(async () => retry.click());
      assert.equal(retry.isConnected, false);
      assert.equal(results.getAttribute("aria-busy"), "true");
      assert.equal(document.activeElement === results, true);
      await act(async () => reply.reject(new Error("synthetic joined refusal")));
      assert.equal(document.activeElement === button(host, "Retry"), true);
      assert.equal(population.mock.calls.length, 2);
      return;
    }
    const period = host.querySelector<HTMLElement>('[aria-label="Runs history"] button[aria-label$=" Dates"]');
    assert.ok(period);
    if (outcome === "moved focus") outside.focus();
    if (outcome === "temporary toolbar" || outcome === "surviving toolbar") {
      period.focus();
      assert.equal(document.activeElement === period, true);
    }
    await act(async () => reply.resolve(selected));
    assert.equal(retry.isConnected, false);
    if (outcome === "surviving toolbar") {
      assert.equal(host.querySelector('[aria-label="Runs history"] button[aria-label$=" Dates"]') === period, true);
      assert.equal(document.activeElement === period, true);
      assert.ok(host.querySelector('[aria-label="Runs"]'));
      return;
    }
    assert.equal(period.isConnected, false);
    assert.equal(document.activeElement === (outcome === "moved focus" ? outside : results), true);
    assert.ok(results.matches('section[tabindex="-1"].ds-focus'));
    if (outcome === "temporary toolbar") {
      assert.ok(host.querySelector(loadingSelector));
      const breadcrumb = button(host, "Analytics");
      breadcrumb.focus();
      await act(async () => browse.resolve({ selection: selected, browse: browseResult(selected, runs) }));
      assert.equal(document.activeElement === breadcrumb, true);
    }
    assert.ok(host.querySelector('input[aria-label="Search runs"]'));
  } finally {
    outside.remove();
    await dispose();
  }
});
function button(host: HTMLElement, label: string) {
  const match = [...host.querySelectorAll("button")].find(candidate => candidate.textContent === label);
  assert.ok(match, label);
  return match;
}
async function beginPassiveRefresh(client: ActivityClient, host: HTMLElement) {
  const next = selection([{ status: "done", title: "Updated result" }]);
  const refreshed = { ...next, snapshot: { ...next.snapshot, token: "ap1.refreshed.signature" } };
  const population = vi.mocked(client.activityPopulation);
  const read = vi.mocked(client.readActivityPopulation);
  const populationReply = Promise.withResolvers<Population>();
  const browseReply = Promise.withResolvers<BrowseReply>();
  population.mockReturnValueOnce(populationReply.promise);
  read.mockReturnValueOnce(browseReply.promise);
  const retry = button(host, "Retry");
  retry.focus();
  await act(async () => changeRunData(client, refreshed.report.from));
  assert.equal(population.mock.calls.length, 2);
  assert.equal(read.mock.calls.length, 1);
  assert.equal(document.activeElement === retry, true);
  assert.equal(button(host, "Retry") === retry, true);
  await act(async () => populationReply.resolve(refreshed));
  assert.deepEqual(read.mock.calls[1]?.slice(0, 2), [refreshed, runs]);
  assert.equal(document.activeElement === retry, true);
  assert.equal(button(host, "Retry") === retry, true);
  assert.equal(host.querySelector(loadingSelector) === null, true);
  return { retry, browseReply, refreshed };
}
it.each(["success", "repeated refusal", "breadcrumb focus"] as const)("keeps focused Runs Retry through a served passive refresh: %s", async outcome => {
  const selected = selection([{ status: "done" }]);
  const client = clientOf(selected);
  vi.mocked(client.readActivityPopulation).mockRejectedValueOnce(new Error("initial browse refusal"));
  const { host, render, dispose } = mountReport(client, selected);
  try {
    await render();
    const { retry, browseReply, refreshed } = await beginPassiveRefresh(client, host);
    if (outcome === "repeated refusal") {
      await act(async () => browseReply.reject(new Error("updated browse refusal")));
      assert.equal(button(host, "Retry") === retry, true);
      assert.equal(document.activeElement === retry, true);
      return;
    }
    const breadcrumb = button(host, "Analytics");
    if (outcome === "breadcrumb focus") breadcrumb.focus();
    await act(async () => browseReply.resolve({ selection: refreshed, browse: browseResult(refreshed, runs) }));
    assert.match(host.querySelector("table")?.textContent ?? "", /Updated result/);
    assert.equal(retry.isConnected, false);
    assert.equal(document.activeElement === (outcome === "success" ? host.querySelector(headingSelector) : breadcrumb), true);
  } finally { await dispose(); }
});
it("keeps the focused Runs refusal through a population failure until the authoritative browse succeeds", async () => {
  const selected = selection([{ status: "done" }]);
  const next = selection([{ status: "done", title: "Recovered result" }]);
  const refreshed = { ...next, snapshot: { ...next.snapshot, token: "ap1.recovered.signature" } };
  const client = clientOf(selected);
  const population = vi.mocked(client.activityPopulation);
  const read = vi.mocked(client.readActivityPopulation);
  const failed = Promise.withResolvers<Population>();
  const recovered = Promise.withResolvers<BrowseReply>();
  population.mockResolvedValueOnce(selected).mockReturnValueOnce(failed.promise).mockResolvedValueOnce(refreshed);
  read.mockRejectedValueOnce(new Error("initial browse refusal")).mockReturnValueOnce(recovered.promise);
  const { host, render, dispose } = mountReport(client, selected);
  try {
    await render();
    const retry = button(host, "Retry");
    const refusal = retry.closest('[role="alert"]');
    assert.ok(refusal);
    retry.focus();
    await act(async () => changeRunData(client, selected.report.from));
    assert.equal(population.mock.calls.length, 2);
    assert.equal(document.activeElement === retry, true);
    await act(async () => failed.reject(new Error("passive population refusal")));
    assert.equal(read.mock.calls.length, 1);
    assert.equal(button(host, "Retry") === retry, true);
    assert.equal(retry.closest('[role="alert"]') === refusal, true);
    assert.equal(document.activeElement === retry, true);
    assert.equal(host.querySelector('input[aria-label="Search runs"]') === null, true);
    await act(async () => changeRunData(client, selected.report.from));
    assert.equal(population.mock.calls.length, 3);
    assert.equal(read.mock.calls.length, 2);
    assert.deepEqual(read.mock.calls[1]?.slice(0, 2), [refreshed, runs]);
    assert.equal(document.activeElement === retry, true);
    await act(async () => recovered.resolve({ selection: refreshed, browse: browseResult(refreshed, runs) }));
    assert.equal(retry.isConnected, false);
    assert.equal(document.activeElement === host.querySelector(headingSelector), true);
    assert.match(host.querySelector("table")?.textContent ?? "", /Recovered result/);
  } finally { await dispose(); }
});
it.each(["repeat refusal", "navigate away"] as const)("keyboard Retry joins the pending Runs read: %s", async outcome => {
  const selected = selection([{ status: "done" }]);
  const client = clientOf(selected);
  vi.mocked(client.readActivityPopulation).mockRejectedValueOnce(new Error("initial browse refusal"));
  const { host, render, dispose } = mountReport(client, selected);
  const outside = document.body.appendChild(document.createElement("button"));
  try {
    await render();
    const { retry, browseReply, refreshed } = await beginPassiveRefresh(client, host);
    await act(async () => {
      retry.click();
      retry.click();
    });
    assert.equal(document.activeElement === host.querySelector(headingSelector), true);
    assert.equal(retry.isConnected, false);
    assert.ok(host.querySelector(loadingSelector));
    assert.equal(vi.mocked(client.activityPopulation).mock.calls.length, 2);
    assert.equal(vi.mocked(client.readActivityPopulation).mock.calls.length, 2);
    if (outcome === "navigate away") {
      await act(async () => button(host, "Analytics").click());
      outside.focus();
    }
    await act(async () => {
      if (outcome === "repeat refusal") browseReply.reject(new Error("repeated browse refusal"));
      else browseReply.resolve({ selection: refreshed, browse: browseResult(refreshed, runs) });
    });
    if (outcome === "repeat refusal") assert.equal(document.activeElement === button(host, "Retry"), true);
    else {
      assert.equal(document.activeElement === outside, true);
      assert.equal(host.querySelector('[aria-label="Analytics runs"]') === null, true);
      assert.ok(host.querySelector('[aria-label="Runs"]'));
    }
  } finally {
    await dispose();
    outside.remove();
  }
});
it("announces and retains the latest cold Runs refusal for the exact requested page", async () => {
  const selected = selection([{ status: "done" }]);
  const client = clientOf(selected);
  const browse = { ...runs, workflow: "fixture", query: "Person", page: 1 };
  const replacement = Promise.withResolvers<BrowseReply>();
  const refresh = Promise.withResolvers<Population>();
  const read = vi.mocked(client.readActivityPopulation);
  const code = "ACTIVITY_POPULATION_WORKFLOW_UNAVAILABLE";
  const unavailable = httpError(503, { state: "error", code: "DASHBOARD_READ_FAILED", message: "Selected read unavailable", retryable: true });
  read.mockRejectedValueOnce(unavailable).mockReturnValueOnce(replacement.promise);
  const { host, render, dispose } = mountReport(client, selected, browse);
  const alerts = () => [...host.querySelectorAll('[role="alert"]')].map(node => node.querySelector("span")?.textContent);
  try {
    await render();
    assert.deepEqual(alerts(), ["Could not load Analytics"]);
    const retry = button(host, "Retry");
    retry.focus();
    await activateLoadedRetry(host, retry);
    assert.deepEqual(read.mock.calls.map(call => call.slice(0, 2)), [[selected, browse], [selected, browse]]);
    await act(async () => replacement.reject(httpError(409, { state: "error", code, message: ERROR_CATALOG[code].text, retryable: false })));
    assert.deepEqual(alerts(), ["This workflow has no runs in the selected Analytics period"]);
    const nextRetry = button(host, "Retry");
    assert.ok(document.activeElement === nextRetry);
    vi.mocked(client.activityPopulation).mockReturnValueOnce(refresh.promise);
    await act(async () => changeRunData(client, selected.report.from));
    assert.deepEqual(alerts(), ["This workflow has no runs in the selected Analytics period"]);
    assert.ok(document.activeElement === nextRetry);
    await act(async () => refresh.reject(unavailable));
    assert.deepEqual(alerts(), ["This workflow has no runs in the selected Analytics period"]);
    assert.ok(document.activeElement === nextRetry);
  } finally { await dispose(); }
});
function logsClient(selected: Population) {
  const client = clientOf(selected);
  const [run] = selected.population;
  const fixture = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.runId === FIXTURE_IDS.doneRun);
  assert.ok(fixture && run);
  const row = QueueSurfaceWireSchema.parse({ ...fixture, runId: run.runId, workflowId: run.workflowId });
  client.dashboardDay = vi.fn(async () => ({ ...FIXTURE_DAY_WIRE, queueSurfaces: [row] }));
  const detail = FIXTURE_RUN_DETAILS[FIXTURE_IDS.doneRun];
  client.runDetail = vi.fn(async () => RunDetailWireSchema.parse({
    ...detail, runId: row.runId, rowRevision: row.rowRevision, availableSections: ["logs"], captures: undefined,
    timeline: { events: [], steps: [] },
    header: { ...detail.header, runId: row.runId, attempt: row.attempt, traceId: row.traceId, workflowId: row.workflowId },
  }));
  client.runSection = vi.fn<ActivityClient["runSection"]>(async runId => RunDetailSectionResponseSchema.parse({ section: "logs",
    payload: { runId, rows: [], notes: [], nextCursor: { state: "absent", reason: "end-of-page" } },
  }));
  return client;
}
async function focusReportSearch(host: HTMLElement, surface: "Runs" | "Logs") {
  const label = surface === "Logs" ? "Search logs" : "Search runs";
  if (surface === "Logs") await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Search logs"]')?.click());
  const selector = `input[aria-label="${label}"]`;
  const search = host.querySelector<HTMLInputElement>(selector);
  assert.ok(search);
  search.focus();
  if (surface === "Logs") await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "Person");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return { search, selector };
}
function loadedDrilldown(selected: Population, surface: "Runs" | "Logs") {
  if (surface === "Logs") return {
    client: logsClient(selected), browse: { ...runs, run: selected.population[0].runId }, focusTarget: logsSelector,
  };
  return { client: clientOf(selected), browse: { ...runs, query: "Person" }, focusTarget: headingSelector };
}
it.each([
  ["Runs", "success"], ["Runs", "failure"], ["Logs", "success"], ["Logs", "failure"],
] as const)("keeps the loaded %s search mounted through an isolated reset until %s", async (surface, outcome) => {
  const selected = selection([{ status: "done" }]);
  const { client, browse } = loadedDrilldown(selected, surface);
  const refreshed = { ...selected, snapshot: { ...selected.snapshot, token: "ap1.reset.signature" } };
  const population = Promise.withResolvers<Population>();
  const read = Promise.withResolvers<BrowseReply>();
  const { host, render, dispose } = mountReport(client, selected, browse);
  try {
    await render();
    const { search, selector } = await focusReportSearch(host, surface);
    vi.mocked(client.activityPopulation).mockReturnValueOnce(population.promise);
    vi.mocked(client.readActivityPopulation).mockReturnValueOnce(read.promise);
    await act(async () => dropKeptResults(client));
    assert.equal(vi.mocked(client.activityPopulation).mock.calls.length, 2);
    assert.equal(vi.mocked(client.readActivityPopulation).mock.calls.length, 1);
    assert.equal(host.querySelector(selector) === search, true);
    assert.equal(document.activeElement === search, true);
    assert.equal(host.querySelector(loadingSelector) === null, true);
    const row = host.querySelector<HTMLAnchorElement>('a[aria-label^="Open logs for"]');
    assert.equal(search.value, "Person");
    if (surface === "Runs") {
      assert.ok(row);
      assert.equal(row.getAttribute("aria-disabled"), "true");
      await act(async () => row.click());
      assert.equal(host.querySelector(logsSelector) === null, true);
    }
    await act(async () => population.resolve(refreshed));
    assert.deepEqual(vi.mocked(client.readActivityPopulation).mock.calls[1]?.slice(0, 2), [refreshed, browse]);
    assert.equal(host.querySelector(selector) === search, true);
    assert.equal(document.activeElement === search, true);
    await act(async () => {
      if (outcome === "failure") read.reject(new Error("synthetic refreshed browse refusal"));
      else read.resolve({ selection: refreshed, browse: browseResult(refreshed, browse) });
    });
    if (outcome === "failure") {
      loadedRetry(host);
      assert.equal(document.activeElement === host.querySelector(headingSelector), true);
      return;
    }
    assert.equal(host.querySelector(selector) === search, true);
    assert.equal(document.activeElement === search, true);
    assert.equal(search.value, "Person");
    if (row) assert.equal(row.getAttribute("aria-disabled"), null);
  } finally { await dispose(); }
});
function loadedRetry(host: HTMLElement) {
  const actions = [...host.querySelectorAll("button")].filter(node => node.textContent === "Retry");
  assert.equal(actions.length, 1);
  const [retry] = actions;
  assert.equal(retry.tabIndex, 0);
  assert.equal(retry.disabled, false);
  const alert = host.querySelector('[role="alert"]');
  assert.equal(alert?.textContent, `Could not load Analytics ${ERROR_CATALOG.DASHBOARD_READ_FAILED.text}Retry`);
  assert.equal(host.querySelector(`table, input[aria-label="Search runs"], ${logsSelector}`) === null, true, "nothing old stays under the message");
  return retry;
}
async function activateLoadedRetry(host: HTMLElement, retry: HTMLButtonElement) {
  await act(async () => {
    retry.click();
    retry.click();
  });
  const heading = host.querySelector(headingSelector);
  assert.ok(heading?.classList.contains("ds-focus"));
  assert.equal(document.activeElement === heading, true);
  assert.equal(retry.isConnected, false);
  assert.ok(host.querySelector(loadingSelector));
}
it.each(["Runs", "Logs"] as const)("recovers an interrupted first %s read after both reconnect population reads fail", async surface => {
  const selected = selection([{ status: "done" }, { status: "failed" }]);
  const refreshed = { ...selected, snapshot: { ...selected.snapshot, token: "ap1.recovered.signature" } };
  const { client, focusTarget } = loadedDrilldown(selected, surface);
  const browse = surface === "Runs" ? { metric: "failed", page: 0 } as const : { ...runs, run: selected.population[0].runId };
  const original = Promise.withResolvers<BrowseReply>();
  const reconnect = Promise.withResolvers<Population>();
  const replacement = Promise.withResolvers<BrowseReply>();
  const population = vi.mocked(client.activityPopulation);
  const read = vi.mocked(client.readActivityPopulation);
  const refused = httpError(503, { state: "error", code: "DASHBOARD_READ_FAILED", message: "Population unavailable", retryable: true });
  population.mockResolvedValueOnce(selected).mockRejectedValueOnce(refused).mockReturnValueOnce(reconnect.promise).mockResolvedValueOnce(refreshed);
  read.mockReturnValueOnce(original.promise).mockReturnValueOnce(replacement.promise);
  const { host, render, dispose } = mountReport(client, selected, surface === "Runs" ? null : browse);
  const alerts = () => [...host.querySelectorAll('[role="alert"]')].map(node => node.textContent);
  try {
    await render();
    if (surface === "Runs") {
      const openFailed = host.querySelector<HTMLButtonElement>('button[aria-label="Open failed runs"]');
      assert.ok(openFailed);
      await act(async () => openFailed.click());
    }
    assert.deepEqual(read.mock.calls[0]?.slice(0, 2), [selected, browse]);
    assert.ok(host.querySelector(loadingSelector));
    await act(async () => dropKeptResults(client));
    assert.equal(population.mock.calls.length, 2);
    assert.deepEqual(alerts(), [`Could not load Analytics ${ERROR_CATALOG.DASHBOARD_READ_FAILED.text}Retry`]);
    const retry = loadedRetry(host);
    retry.focus();
    await act(async () => changeRunData(client, selected.report.from));
    assert.equal(population.mock.calls.length, 3);
    assert.equal(document.activeElement === retry, true);
    await act(async () => reconnect.reject(refused));
    await act(async () => original.resolve({ selection: selected, browse: browseResult(selected, browse) }));
    assert.equal(read.mock.calls.length, 1);
    assert.deepEqual(alerts(), [`Could not load Analytics ${ERROR_CATALOG.DASHBOARD_READ_FAILED.text}Retry`]);
    assert.equal(loadedRetry(host) === retry && document.activeElement === retry, true);
    assert.equal(host.querySelector(`table, ${logsSelector}`) === null, true);
    assert.equal(vi.mocked(client.runDetail).mock.calls.length, 0);
    await activateLoadedRetry(host, retry);
    assert.equal(population.mock.calls.length, 4);
    assert.deepEqual(read.mock.calls[1]?.slice(0, 2), [refreshed, browse]);
    assert.deepEqual(alerts(), []);
    await act(async () => replacement.resolve({ selection: refreshed, browse: browseResult(refreshed, browse) }));
    assert.deepEqual(alerts(), []);
    assert.equal(retry.isConnected, false);
    const result = host.querySelector(focusTarget);
    assert.ok(result);
    assert.equal(document.activeElement === result, true);
    assert.match(host.querySelector(surface === "Runs" ? "table" : logsSelector)?.textContent ?? "", surface === "Runs" ? /Person 2/ : /Person 1/);
  } finally { await dispose(); }
});
it.each([
  ["Runs", "population", "explicit"], ["Logs", "population", "repeat refusal"],
  ["Runs", "browse", "joined"], ["Logs", "browse", "outside"],
] as const)("recovers loaded %s after passive %s refusal: %s", async (surface, refusal, mode) => {
  const selected = selection([{ status: "done" }]);
  const { client, browse, focusTarget } = loadedDrilldown(selected, surface);
  const rejected = { ...selected, snapshot: { ...selected.snapshot, token: "ap1.refused.signature" } };
  const recovered = { ...selected, snapshot: { ...selected.snapshot, token: "ap1.recovered.signature" } };
  const population = vi.mocked(client.activityPopulation);
  const read = vi.mocked(client.readActivityPopulation);
  const nextPopulation = Promise.withResolvers<Population>();
  const nextBrowse = Promise.withResolvers<BrowseReply>();
  const { host, render, dispose } = mountReport(client, selected, browse);
  const outside = document.body.appendChild(document.createElement("button"));
  try {
    await render();
    const { search, selector } = await focusReportSearch(host, surface);
    const assertNothingOld = () => assert.equal(host.querySelector(`table, ${selector}, ${logsSelector}`) === null, true);
    if (refusal === "population") population.mockRejectedValueOnce(new Error("passive population refusal"));
    else {
      population.mockResolvedValueOnce(rejected);
      read.mockRejectedValueOnce(new Error("passive browse refusal"));
    }
    await act(async () => changeRunData(client, selected.report.from));
    assert.equal(search.isConnected, false);
    assert.equal(document.activeElement === host.querySelector(headingSelector), true);
    const retry = loadedRetry(host);
    retry.focus();
    let action = retry;
    if (mode === "repeat refusal") {
      const repeat = Promise.withResolvers<Population>();
      population.mockReturnValueOnce(repeat.promise);
      await activateLoadedRetry(host, retry);
      await act(async () => repeat.reject(new Error("repeated population refusal")));
      action = loadedRetry(host);
      assert.equal(document.activeElement === action, true);
    }
    population.mockReturnValueOnce(nextPopulation.promise);
    read.mockReturnValueOnce(nextBrowse.promise);
    if (mode === "joined") {
      await act(async () => changeRunData(client, selected.report.from));
      assert.equal(loadedRetry(host) === retry, true);
      assert.equal(document.activeElement === retry, true);
    }
    await activateLoadedRetry(host, action);
    assert.equal(population.mock.calls.length, mode === "repeat refusal" ? 4 : 3);
    assertNothingOld();
    if (mode === "outside") outside.focus();
    await act(async () => nextPopulation.resolve(recovered));
    assert.deepEqual(read.mock.lastCall?.slice(0, 2), [recovered, browse]);
    assertNothingOld();
    await act(async () => nextBrowse.resolve({ selection: recovered, browse: browseResult(recovered, browse) }));
    if (surface === "Runs") assert.equal(host.querySelector<HTMLInputElement>(selector)?.value, "Person");
    else assert.ok(host.querySelector('button[aria-label="More actions"]'));
    assert.equal(host.querySelector(loadingSelector) === null, true);
    assert.equal(host.querySelector('[role="alert"]') === null, true);
    assert.equal([...host.querySelectorAll("button")].some(node => node.textContent === "Retry"), false);
    assert.equal(document.activeElement === (mode === "outside" ? outside : host.querySelector(focusTarget)), true);
    if (surface === "Runs") assert.equal(host.querySelector('a[aria-label^="Open logs for"]')?.getAttribute("aria-disabled"), null);
    assert.equal(vi.mocked(client.exportActivityPopulationCsv).mock.calls.length, 0);
  } finally {
    await dispose();
    outside.remove();
  }
});
async function buildRecoveryStylesheet() {
  const { build } = await import("vite");
  const { default: tailwindcss } = await import("@tailwindcss/vite");
  const root = resolve(import.meta.dirname, "../../../../src/dashboard");
  const entry = "\0report-retry-styles";
  const result = await build({
    root, configFile: false, envFile: false, logLevel: "warn",
    plugins: [{
      name: "report-retry-styles",
      resolveId: id => id === "report-retry-styles" ? entry : undefined,
      load: id => id === entry ? `
        import "/app/index.css";
        import "/ds/theme/hub-theme.css";
        import "/ds/theme/tokens.css";
      ` : undefined,
    }, tailwindcss()],
    build: { write: false, cssCodeSplit: false, rolldownOptions: { input: "report-retry-styles" } },
  });
  assert.ok(!Array.isArray(result) && "output" in result);
  const stylesheet = result.output.find(file => file.fileName.endsWith(".css"));
  assert.ok(stylesheet?.type === "asset");
  const css = typeof stylesheet.source === "string" ? stylesheet.source : Buffer.from(stylesheet.source).toString("utf8");
  return { path: `/${stylesheet.fileName}`, css };
}
async function assertPaintedRecoveryRings(heading: string, logs: string) {
  const stylesheet = await buildRecoveryStylesheet();
  const origin = "http://report-retry.test";
  const states = [
    { path: "/results", markup: heading, selector: resultsSelector },
    { path: "/runs", markup: heading, selector: headingSelector },
    { path: "/logs", markup: logs, selector: logsSelector },
  ];
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route("**/*", route => {
      const url = route.request().url();
      if (url === origin + stylesheet.path) return route.fulfill({ contentType: "text/css", body: stylesheet.css });
      const state = states.find(candidate => url === origin + candidate.path);
      if (!state) return route.abort();
      return route.fulfill({ contentType: "text/html", body:
        `<!doctype html><html data-hub data-hub-input="keyboard"><head><link rel="stylesheet" href="${stylesheet.path}"></head><body><button>Keyboard entry</button>${state.markup}</body></html>`,
      });
    });
    for (const viewport of [{ width: 1024, height: 720 }, { width: 1440, height: 900 }]) {
      await page.setViewportSize(viewport);
      for (const { path, selector } of states) {
        await page.goto(origin + path);
        await page.keyboard.press("Tab");
        assert.ok(await page.getByRole("button", { name: "Keyboard entry" }).evaluate(node => node === document.activeElement));
        const target = page.locator(selector);
        await target.focus();
        assert.ok(await target.evaluate(node => node === document.activeElement));
        const paint = await target.evaluate(node => {
          const style = getComputedStyle(node);
          return [node.matches(":focus-visible"), style.outlineStyle, style.outlineWidth, style.outlineOffset, style.outlineColor];
        });
        assert.deepEqual(paint, [true, "solid", "2px", "1px", "rgb(36, 93, 158)"], `${path} at ${String(viewport.width)}px`);
        assert.ok(await target.isVisible());
      }
    }
  } finally { await browser.close(); }
}
it("paints the keyboard ring on the Runs heading and on the exact served Logs recovery target", async () => {
  const selected = selection([{ status: "done" }]);
  const client = logsClient(selected);
  const [run] = selected.population;
  const browse = { ...runs, run: run.runId };
  const reply = Promise.withResolvers<BrowseReply>();
  vi.mocked(client.readActivityPopulation).mockRejectedValueOnce(new Error("initial browse refusal")).mockReturnValueOnce(reply.promise);
  const { host, render, dispose } = mountReport(client, selected, browse);
  try {
    await render();
    const retry = button(host, "Retry");
    await act(async () => {
      retry.focus();
      retry.click();
    });
    const heading = host.querySelector(headingSelector);
    assert.ok(heading);
    assert.equal(document.activeElement === heading, true);
    const headingMarkup = host.innerHTML;
    await act(async () => reply.resolve({ selection: selected, browse: browseResult(selected, browse) }));
    const logs = host.querySelector(logsSelector);
    assert.ok(logs);
    assert.equal(document.activeElement === logs, true);
    assert.equal(logs.querySelector("h2")?.textContent, run.title);
    assert.deepEqual(vi.mocked(client.runDetail).mock.calls.map(([id]) => id), [run.runId]);
    await assertPaintedRecoveryRings(headingMarkup, host.innerHTML);
  } finally { await dispose(); }
});
