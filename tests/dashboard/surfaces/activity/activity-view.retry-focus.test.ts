// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it } from "vitest";
import { ViewNavigationContext, type ViewNavigation } from "../../../../src/dashboard/app/navigation/view-route-model.js";
import { dropKeptResults } from "../../../../src/dashboard/state/async-resource.js";
import { ActivityReport } from "../../../../src/dashboard/surfaces/activity/activity.js";
import { activityRangeValue } from "../../../../src/dashboard/surfaces/activity/activity-model.js";
import { changeRunData, clientOf, selection } from "../../../support/helpers/dashboard/activity-wiring-fixtures.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  root = undefined;
});

type AnalyticsRetryMode = "recover" | "passive refusal" | "move focus before failure" | "move focus" | "leave view";
type PopulationSelection = ReturnType<typeof selection>;
type RetryFocusProbe = {
  mode: AnalyticsRetryMode;
  host: HTMLElement;
  region: Element;
  period: HTMLElement;
  outside: HTMLElement;
  client: object;
  reads: { readonly length: number };
  refresh: { reject(reason: Error): void; resolve(value: PopulationSelection): void };
  selected: PopulationSelection;
};
const analyticsAlert = (host: ParentNode) => host.querySelector('[role="alert"]')?.textContent ?? "";
const retryButton = (host: ParentNode) => {
  const retry = [...host.querySelectorAll("button")].find(button => button.textContent === "Retry");
  assert.ok(retry);
  return retry;
};
const pressRetry = async (host: ParentNode) => {
  await act(async () => {
    retryButton(host).focus();
    retryButton(host).click();
  });
};
const focusBeforeRepeatedFailure = (mode: AnalyticsRetryMode, period: HTMLElement) => {
  if (mode === "move focus before failure") period.focus();
};
const repeatedFailureFocus = (mode: AnalyticsRetryMode, period: HTMLElement, retry: () => HTMLElement) => mode === "move focus before failure" ? period : retry();
const refocusAfterRetry = (mode: AnalyticsRetryMode, period: HTMLElement, outside: HTMLElement) => {
  if (mode === "move focus") period.focus();
  if (mode === "leave view") outside.focus();
  if (mode === "leave view") return act(async () => root?.render(null));
};
const keepsRecoveredFocus = (mode: AnalyticsRetryMode) => mode === "recover" || mode === "move focus before failure";
const assertPassiveRefusal = async (probe: RetryFocusProbe) => {
  assert.equal(document.activeElement === probe.region, true);
  await act(async () => dropKeptResults(probe.client));
  assert.equal(probe.reads.length, 0, "a passive refresh started");
  await act(async () => probe.refresh.reject(new Error("synthetic passive failure")));
  assert.equal(document.activeElement === probe.region, true);
  assert.match(analyticsAlert(probe.host), /Could not load Analytics/);
  assert.equal(retryButton(probe.host).tabIndex, 0);
};
const assertRecoveredRetryFocus = async (probe: RetryFocusProbe) => {
  assert.ok(probe.host.querySelector('[aria-label="Runs"]'));
  assert.equal(document.activeElement === probe.region, true);
  probe.period.focus();
  await act(async () => changeRunData(probe.client, probe.selected.report.from));
  assert.equal(probe.reads.length, 0, "a passive refresh started");
  await act(async () => probe.refresh.resolve(probe.selected));
  assert.equal(document.activeElement === probe.period, true);
};
const assertDisplacedRetryFocus = (mode: AnalyticsRetryMode, host: HTMLElement, period: HTMLElement, outside: HTMLElement) => {
  assert.equal(document.activeElement === (mode === "move focus" ? period : outside), true);
  if (mode === "leave view") assert.equal(host.childElementCount, 0);
};
const settleRetryFocus = (probe: RetryFocusProbe) => {
  if (probe.mode === "passive refusal") return assertPassiveRefusal(probe);
  if (keepsRecoveredFocus(probe.mode)) return assertRecoveredRetryFocus(probe);
  assertDisplacedRetryFocus(probe.mode, probe.host, probe.period, probe.outside);
};
it.each([
  "recover", "passive refusal", "move focus before failure", "move focus", "leave view",
] as const)("keeps Analytics retry focus scoped to the active read: %s", async mode => {
  const selected = selection();
  const first = Promise.withResolvers<typeof selected>();
  const second = Promise.withResolvers<typeof selected>();
  const third = Promise.withResolvers<typeof selected>();
  const refresh = Promise.withResolvers<typeof selected>();
  const reads = [first, second, third, refresh];
  const client = { ...clientOf(selected), activityPopulation: () => reads.shift()!.promise };
  const host = document.body.appendChild(document.createElement("div"));
  const outside = document.body.appendChild(document.createElement("button"));
  root = createRoot(host);
  await act(async () => root?.render(createElement(ActivityReport, { client, range: activityRangeValue(selected.report), today: selected.report.to, onRange() {} })));
  await act(async () => first.reject(new Error("synthetic initial failure")));
  assert.match(analyticsAlert(host), /Could not load Analytics/);
  await pressRetry(host);
  const region = host.querySelector('[aria-label="Analytics results"]');
  assert.ok(region);
  assert.equal(document.activeElement === region, true);
  const period = host.querySelector<HTMLButtonElement>('[aria-label="Runs history"] button[aria-label$=" Dates"]')!;
  focusBeforeRepeatedFailure(mode, period);
  await act(async () => second.reject(new Error("synthetic repeated failure")));
  assert.match(analyticsAlert(host), /Could not load Analytics/);
  assert.equal(document.activeElement === repeatedFailureFocus(mode, period, () => retryButton(host)), true);
  await pressRetry(host);
  const leaving = refocusAfterRetry(mode, period, outside);
  if (mode === "leave view") await leaving;
  await act(async () => third.resolve(selected));
  const settled = settleRetryFocus({ mode, host, region, period, outside, client, reads, refresh, selected });
  if (settled) await settled;
});

it.each(["stay in results", "move outside", "focus temporary toolbar"] as const)("preserves focus when retained Analytics runs arrive after Retry: %s", async mode => {
  const selected = selection();
  const first = Promise.withResolvers<typeof selected>();
  const second = Promise.withResolvers<typeof selected>();
  const reads = [first, second];
  const client = { ...clientOf(selected), activityPopulation: () => reads.shift()!.promise };
  const navigation: ViewNavigation = { view: { activityBrowse: { metric: "completed", page: 0 } }, start: false, setStart() {}, update() {} };
  const host = document.body.appendChild(document.createElement("div"));
  const outside = document.body.appendChild(document.createElement("button"));
  root = createRoot(host);
  await act(async () => root?.render(createElement(ViewNavigationContext.Provider, { value: navigation },
    createElement(ActivityReport, { client, range: activityRangeValue(selected.report), today: selected.report.to, onRange() {} }))));
  await act(async () => first.reject(new Error("synthetic population failure")));
  assert.match(analyticsAlert(host), /Could not load Analytics/);
  assert.equal(host.querySelector('[aria-label="Analytics runs"]') === null, true);
  await pressRetry(host);
  const region = host.querySelector('[aria-label="Analytics results"]');
  assert.ok(region);
  assert.equal(document.activeElement === region, true);
  const destination = mode === "focus temporary toolbar" ? host.querySelector<HTMLButtonElement>('[aria-label="Runs history"] button[aria-label$=" Dates"]')! : outside;
  if (mode !== "stay in results") destination.focus();
  assert.equal(document.activeElement === (mode === "stay in results" ? region : destination), true);
  await act(async () => second.resolve(selected));
  assert.equal(document.activeElement === (mode === "move outside" ? outside : region), true);
  assert.ok(region.matches('section[tabindex="-1"].ds-focus'));
  assert.ok(region.querySelector<HTMLInputElement>('input[aria-label="Search runs"]')?.tabIndex === 0);
});
