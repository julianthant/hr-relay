// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { httpError } from "../../../../src/dashboard/client/errors.js";
import { dropKeptResults } from "../../../../src/dashboard/state/async-resource.js";
import { ActivityReport } from "../../../../src/dashboard/surfaces/activity/activity.js";
import { activityRangeValue } from "../../../../src/dashboard/surfaces/activity/activity-model.js";
import { analyticsPeriodLabel } from "../../../../src/dashboard/surfaces/activity/analytics-model.js";
import { changeRunData, clientOf, selection } from "../../../support/helpers/dashboard/activity-wiring-fixtures.js";

const refusal = httpError(503, {
  state: "error", code: "DASHBOARD_READ_FAILED", message: "Population unavailable", retryable: true,
});
const failureText = "Could not load AnalyticsRetry";
const reportSelector = '[aria-label="Runs"], table[aria-label="Workflows"]';

function summaryAlerts(host: HTMLElement) {
  return [...host.querySelectorAll('[role="alert"]')];
}

function summaryRetry(host: HTMLElement, results: HTMLElement) {
  assert.deepEqual(summaryAlerts(host).map(alert => alert.textContent), [failureText]);
  const actions = [...host.querySelectorAll("button")].filter(button => button.textContent === "Retry");
  assert.equal(actions.length, 1);
  const [retry] = actions;
  assert.ok(results.contains(retry));
  assert.equal(retry.tabIndex, 0);
  assert.equal(retry.disabled, false);
  return retry;
}

it.each([
  ["success", "focus stays"],
  ["success", "focus moves"],
  ["refusal", "focus stays"],
  ["refusal", "focus moves"],
] as const)("keeps Export focus and blocks stale activation through passive refresh %s when %s", async (outcome, mode) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const selected = selection([{ status: "failed" }]);
  const refreshed = selection([{ status: "done" }]);
  const client = clientOf(selected);
  const refresh = Promise.withResolvers<typeof selected>();
  const population = vi.mocked(client.activityPopulation).mockResolvedValueOnce(selected).mockReturnValueOnce(refresh.promise);
  const exportCsv = vi.mocked(client.exportActivityPopulationCsv).mockRejectedValueOnce(refusal);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const exportButton = () => [...host.querySelectorAll("button")].find(button => button.textContent === "Export");
  try {
    await act(async () => root.render(createElement(ActivityReport, {
      client, range: activityRangeValue(selected.report), today: selected.report.to, onRange() {},
    })));
    const action = exportButton();
    const previous = host.querySelector<HTMLButtonElement>('[aria-label="Runs history"] button[aria-label$=" Dates"]');
    assert.ok(action && previous);
    assert.equal(action.hasAttribute("aria-disabled"), false);
    action.focus();
    await act(async () => changeRunData(client, selected.report.from));
    assert.equal(population.mock.calls.length, 2);
    assert.equal(exportButton() === action && document.activeElement === action, true);
    assert.equal(action.getAttribute("aria-disabled"), "true");
    assert.equal(action.disabled, false);
    assert.equal(action.tabIndex, 0);
    await act(async () => {
      action.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      action.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    });
    assert.equal(exportCsv.mock.calls.length, 0);
    if (mode === "focus moves") previous.focus();
    if (outcome === "refusal") await act(async () => refresh.reject(refusal));
    else await act(async () => refresh.resolve(refreshed));
    assert.equal(exportButton() === action && document.activeElement === (mode === "focus moves" ? previous : action), true);
    assert.equal(action.getAttribute("aria-disabled"), outcome === "refusal" ? "true" : null);
    assert.equal(action.disabled, false);
    assert.deepEqual(summaryAlerts(host).map(alert => alert.textContent), outcome === "refusal" ? [failureText] : []);
    assert.equal(host.querySelector(reportSelector) === null, outcome === "refusal", "a report that failed to load is not shown");
    assert.equal(exportCsv.mock.calls.length, 0);
    await act(async () => action.click());
    assert.equal(exportCsv.mock.calls.length, outcome === "refusal" ? 0 : 1);
    if (outcome === "success") assert.equal(exportCsv.mock.calls[0]?.[0] === refreshed, true);
    assert.deepEqual(population.mock.calls.map(([from, to]) => [from, to]), Array.from({ length: 2 }, () => [selected.report.from, selected.report.to]));
    assert.equal(vi.mocked(client.readActivityPopulation).mock.calls.length, 0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each([
  ["Open failed runs", "1", { metric: "failed", page: 0 }],
  ["Open needs attention runs", "1", { metric: "outstanding", page: 0 }],
  ["Open runs", "Open runs", { metric: "failed", workflow: "fixture", page: 0 }],
] as const)("takes %s away while the report cannot load and brings it back with the next good read", async (label, text, browse) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const selected = selection([{ status: "failed" }, { status: "blocked" }]);
  const client = clientOf(selected);
  const refresh = Promise.withResolvers<typeof selected>();
  const population = vi.mocked(client.activityPopulation);
  population.mockResolvedValueOnce(selected).mockReturnValueOnce(refresh.promise).mockResolvedValueOnce(selected);
  const read = vi.mocked(client.readActivityPopulation);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const findAction = () => [...host.querySelectorAll("button")].find(button =>
    (button.getAttribute("aria-label") ?? button.textContent?.trim()) === label);
  try {
    await act(async () => root.render(createElement(ActivityReport, {
      client, range: activityRangeValue(selected.report), today: selected.report.to, onRange() {},
    })));
    const details = host.querySelector<HTMLButtonElement>('table[aria-label="Workflows"] button[aria-expanded="false"][aria-label^="Show "]');
    assert.ok(details);
    await act(async () => details.click());
    const action = findAction();
    assert.ok(action);
    assert.equal(action.getAttribute("aria-disabled"), null);
    action.focus();
    await act(async () => changeRunData(client, selected.report.from));
    assert.equal(population.mock.calls.length, 2);
    assert.equal(action.getAttribute("aria-disabled"), "true");
    await act(async () => refresh.reject(refusal));
    assert.deepEqual(summaryAlerts(host).map(alert => alert.textContent), [failureText]);
    assert.equal(findAction() === undefined, true, `${label} is not offered from a report that failed to load`);
    assert.equal(host.querySelector(reportSelector) === null, true);
    assert.equal(document.activeElement === host.querySelector('[aria-label="Analytics results"]'), true, "focus moves to the results");
    assert.equal(read.mock.calls.length, 0);
    assert.equal(host.querySelector('[aria-label="Analytics runs"]') === null, true, `${label} opens no Analytics runs while unavailable`);
    await act(async () => changeRunData(client, selected.report.from));
    assert.deepEqual(population.mock.calls.map(([from, to]) => [from, to]),
      Array.from({ length: 3 }, () => [selected.report.from, selected.report.to]));
    assert.deepEqual(summaryAlerts(host).map(alert => alert.textContent), []);
    const collapsed = host.querySelector<HTMLButtonElement>('table[aria-label="Workflows"] button[aria-expanded="false"][aria-label^="Show "]');
    assert.ok(collapsed);
    await act(async () => collapsed.click());
    const restored = findAction();
    assert.ok(restored);
    assert.equal(restored.textContent?.trim(), text);
    assert.equal(restored.getAttribute("aria-disabled"), null);
    assert.equal(restored.disabled, false);
    assert.equal(restored.tabIndex, 0);
    await act(async () => {
      for (const key of ["Enter", " "]) {
        const press = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        restored.dispatchEvent(press);
        assert.equal(press.defaultPrevented, false);
      }
      restored.click();
    });
    assert.equal(read.mock.calls.length, 1);
    assert.deepEqual(read.mock.calls[0]?.slice(0, 2), [selected, browse]);
    assert.ok(host.querySelector('[aria-label="Analytics runs"]'));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each(["focus stays", "focus moves"] as const)("hides the Analytics report from the first refusal until a good read when %s", async mode => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const selected = selection([{ status: "done" }, { status: "failed" }]);
  const refreshed = selection([{ status: "done" }]);
  const client = clientOf(selected);
  const reconnect = Promise.withResolvers<typeof selected>();
  const failedRetry = Promise.withResolvers<typeof selected>();
  const success = Promise.withResolvers<typeof selected>();
  const population = vi.mocked(client.activityPopulation);
  population.mockResolvedValueOnce(selected).mockRejectedValueOnce(refusal)
    .mockReturnValueOnce(reconnect.promise).mockReturnValueOnce(failedRetry.promise).mockReturnValueOnce(success.promise);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(ActivityReport, {
      client, range: activityRangeValue(selected.report), today: selected.report.to, onRange() {},
    })));
    const results = host.querySelector<HTMLElement>('[aria-label="Analytics results"]');
    const details = host.querySelector<HTMLButtonElement>('table[aria-label="Workflows"] button[aria-expanded="false"][aria-label^="Show "]');
    const drilldown = host.querySelector<HTMLButtonElement>('button[aria-label="Open failed runs"]');
    const exportButton = [...host.querySelectorAll("button")].find(button => button.textContent === "Export");
    assert.ok(results && details && drilldown && exportButton);
    const period = host.querySelector<HTMLButtonElement>('[aria-label="Runs history"] button[aria-label$=" Dates"]');
    assert.ok(period);
    period.focus();
    assert.equal(population.mock.calls.length, 1);
    await act(async () => dropKeptResults(client));
    const retry = summaryRetry(host, results);
    const [alert] = summaryAlerts(host);
    assert.equal(document.activeElement === period, true);
    assert.equal(details.isConnected || drilldown.isConnected || host.querySelector(reportSelector) !== null, false);
    assert.equal(population.mock.calls.length, 2);
    await act(async () => changeRunData(client, selected.report.from));
    assert.equal(summaryRetry(host, results) === retry && summaryAlerts(host)[0] === alert, true);
    assert.equal(document.activeElement === period, true);
    await act(async () => reconnect.reject(refusal));
    assert.equal(population.mock.calls.length, 3);
    assert.equal(summaryRetry(host, results) === retry && summaryAlerts(host)[0] === alert, true);
    assert.equal(document.activeElement === period, true);
    assert.equal(exportButton.getAttribute("aria-disabled"), "true");
    await act(async () => {
      retry.focus();
      retry.click();
    });
    assert.equal(population.mock.calls.length, 4);
    assert.equal(document.activeElement === results, true);
    assert.equal(retry.isConnected, false);
    assert.equal(summaryAlerts(host).length, 0);
    assert.ok(results.querySelector('[aria-label="Loading analytics report"]'));
    assert.equal(host.querySelector(reportSelector) === null, true, "the old report does not come back while Retry reads");
    if (mode === "focus moves") period.focus();
    await act(async () => failedRetry.reject(refusal));
    const restored = summaryRetry(host, results);
    assert.equal(document.activeElement === (mode === "focus moves" ? period : restored), true);
    await act(async () => {
      restored.focus();
      restored.click();
    });
    assert.equal(population.mock.calls.length, 5);
    await act(async () => success.resolve(refreshed));
    assert.equal(document.activeElement === results, true);
    assert.equal(restored.isConnected, false);
    assert.equal(summaryAlerts(host).length, 0);
    assert.ok(host.querySelector('[aria-label="Runs"]'));
    assert.equal(host.querySelector('button[aria-label="Open failed runs"]') === null, true);
    assert.equal(exportButton.hasAttribute("aria-disabled"), false);
    assert.equal(population.mock.calls.length, 5);
    assert.equal(vi.mocked(client.readActivityPopulation).mock.calls.length, 0);
    assert.equal(vi.mocked(client.exportActivityPopulationCsv).mock.calls.length, 0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each([
  ["503", "focus stays"],
  ["503", "focus moves"],
  ["success", "focus stays"],
  ["success", "focus moves"],
] as const)("keeps the requested Analytics period refusal mounted through reconnect until %s when %s", async (outcome, focus) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const initial = selection([{ status: "failed" }]);
  const requested = selection([{ status: "done" }], "2026-08-02");
  const client = clientOf(initial);
  const reconnect = Promise.withResolvers<typeof requested>();
  const population = vi.mocked(client.activityPopulation);
  population.mockResolvedValueOnce(initial).mockRejectedValueOnce(refusal).mockReturnValueOnce(reconnect.promise);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = (range: typeof initial.report) => act(async () => root.render(createElement(ActivityReport, {
    client, range: activityRangeValue(range), today: initial.report.to, onRange() {},
  })));
  const retryActions = () => [...host.querySelectorAll("button")].filter(button => button.textContent === "Retry");
  const shownPeriod = () => host.querySelector('[aria-label="Runs history"] [data-analytics-period]')?.textContent;
  try {
    await render(initial.report);
    assert.ok(host.querySelector('[aria-label="Open failed runs"]'));
    assert.equal(shownPeriod(), analyticsPeriodLabel(initial.report));
    await render(requested.report);
    const results = host.querySelector<HTMLElement>('[aria-label="Analytics results"]');
    const previousPeriod = host.querySelector<HTMLButtonElement>('[aria-label="Runs history"] button[aria-label$=" Dates"]');
    const [retry] = retryActions();
    const [alert] = summaryAlerts(host);
    assert.ok(results && previousPeriod && retry && alert);
    assert.equal(results.contains(alert) && alert.contains(retry), true);
    assert.equal(alert.textContent, failureText);
    assert.equal(shownPeriod(), analyticsPeriodLabel(requested.report));
    retry.focus();
    await act(async () => dropKeptResults(client));
    assert.deepEqual(population.mock.calls.map(([from, to]) => [from, to]), [
      [initial.report.from, initial.report.to],
      [requested.report.from, requested.report.to],
      [requested.report.from, requested.report.to],
    ]);
    assert.equal(retryActions().length, 1);
    assert.equal(retryActions()[0] === retry && summaryAlerts(host)[0] === alert, true);
    assert.equal(document.activeElement === retry, true);
    assert.equal(shownPeriod(), analyticsPeriodLabel(requested.report));
    assert.equal(results.querySelector('[aria-label="Runs"]') === null, true);
    if (focus === "focus moves") previousPeriod.focus();
    if (outcome === "503") {
      await act(async () => reconnect.reject(refusal));
      assert.equal(retryActions().length, 1);
      assert.equal(retryActions()[0] === retry && summaryAlerts(host)[0] === alert, true);
      assert.equal(results.querySelector('[aria-label="Runs"]') === null, true);
    } else {
      await act(async () => reconnect.resolve(requested));
      assert.equal(retry.isConnected || alert.isConnected, false);
      assert.equal(retryActions().length, 0);
      assert.ok(results.querySelector('[aria-label="Runs"]'));
      assert.equal(results.querySelector('[aria-label="Open failed runs"]') === null, true);
    }
    assert.equal(document.activeElement === (focus === "focus moves" ? previousPeriod : outcome === "503" ? retry : results), true);
    assert.equal(shownPeriod(), analyticsPeriodLabel(requested.report));
    assert.equal(population.mock.calls.length, 3);
    assert.equal(vi.mocked(client.readActivityPopulation).mock.calls.length, 0);
    assert.equal(vi.mocked(client.exportActivityPopulationCsv).mock.calls.length, 0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
