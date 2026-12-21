// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { httpError } from "../../../../src/dashboard/client/errors.js";
import { dropKeptResults } from "../../../../src/dashboard/state/async-resource.js";
import { ActivityReport } from "../../../../src/dashboard/surfaces/activity/activity.js";
import { activityRangeValue } from "../../../../src/dashboard/surfaces/activity/activity-model.js";
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import { changeRunData, clientOf, selection } from "../../../support/helpers/dashboard/activity-wiring-fixtures.js";

const refusal = httpError(503, {
  state: "error", code: "DASHBOARD_READ_FAILED", message: "Population unavailable", retryable: true,
});
const failureText = `Couldn't load Analytics. ${ERROR_CATALOG.DASHBOARD_READ_FAILED.text}`;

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

it.each(["focus stays", "focus moves"] as const)("retries the retained Analytics summary after two reconnect refusals when %s", async mode => {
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
    const details = host.querySelector<HTMLButtonElement>('button[aria-expanded="false"][aria-label^="Show "]');
    const drilldown = host.querySelector<HTMLButtonElement>('button[aria-label="Open failed runs"]');
    const exportButton = [...host.querySelectorAll("button")].find(button => button.textContent === "Export");
    assert.ok(results && details && drilldown && exportButton);
    await act(async () => details.click());
    details.focus();
    assert.equal(population.mock.calls.length, 1);
    await act(async () => dropKeptResults(client));
    const retry = summaryRetry(host, results);
    const [alert] = summaryAlerts(host);
    assert.equal(document.activeElement === details, true);
    assert.equal(population.mock.calls.length, 2);
    await act(async () => changeRunData(client, selected.report.from));
    assert.equal(summaryRetry(host, results) === retry && summaryAlerts(host)[0] === alert, true);
    assert.equal(document.activeElement === details, true);
    await act(async () => reconnect.reject(refusal));
    assert.equal(population.mock.calls.length, 3);
    assert.equal(summaryRetry(host, results) === retry && summaryAlerts(host)[0] === alert, true);
    assert.equal(document.activeElement === details, true);
    assert.equal(exportButton.disabled, true);
    await act(async () => drilldown.click());
    assert.equal(host.querySelector('[aria-label="Analytics runs"]'), null);
    await act(async () => { retry.focus(); retry.click(); });
    assert.equal(population.mock.calls.length, 4);
    assert.equal(document.activeElement === results, true);
    assert.equal(retry.isConnected, false);
    assert.equal(summaryAlerts(host).length, 0);
    assert.equal(details.isConnected && details.getAttribute("aria-expanded") === "true", true);
    if (mode === "focus moves") details.focus();
    await act(async () => failedRetry.reject(refusal));
    const restored = summaryRetry(host, results);
    assert.equal(document.activeElement === (mode === "focus moves" ? details : restored), true);
    await act(async () => { restored.focus(); restored.click(); });
    assert.equal(population.mock.calls.length, 5);
    await act(async () => success.resolve(refreshed));
    assert.equal(document.activeElement === results, true);
    assert.equal(restored.isConnected, false);
    assert.equal(summaryAlerts(host).length, 0);
    assert.equal(details.isConnected && details.getAttribute("aria-expanded") === "true", true);
    assert.equal(drilldown.isConnected, false);
    assert.equal(exportButton.disabled, false);
    assert.equal(population.mock.calls.length, 5);
    assert.equal(vi.mocked(client.readActivityPopulation).mock.calls.length, 0);
    assert.equal(vi.mocked(client.exportActivityPopulationCsv).mock.calls.length, 0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
