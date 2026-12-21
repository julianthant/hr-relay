// @vitest-environment jsdom
import { dsStatusAccessibleName } from '../../../../src/dashboard/ds/primitives/status-model.js';
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, it, vi } from 'vitest';
import { ViewNavigationContext, type ViewNavigation } from '../../../../src/dashboard/app/navigation/view-route-model.js';
import { dropKeptResults } from '../../../../src/dashboard/state/async-resource.js';
import { ActivityReport } from '../../../../src/dashboard/surfaces/activity/activity.js';
import { ActivityView } from '../../../../src/dashboard/surfaces/activity/activity-view.js';
import { activityRangeValue, type ActivityDateRange } from '../../../../src/dashboard/surfaces/activity/activity-model.js';
import { ERROR_CATALOG } from '../../../../src/models/failures/error-catalog.js';
import { ACTIVITY_SAMPLE_RANGE, ACTIVITY_SAMPLE_TODAY, activitySample, useActivitySampleReport } from '../../../support/fixtures/dashboard/activity-sample.js';
import { analyticsPeriodLabel } from '../../../../src/dashboard/surfaces/activity/analytics-model.js';
import { clientOf, selection, changeRunData } from '../../../support/helpers/dashboard/activity-wiring-fixtures.js';
import type { ActivityViewState } from '../../../../src/dashboard/surfaces/activity/activity-view-model.js';
Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
Reflect.set(globalThis, 'ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); document.body.replaceChildren(); root = undefined; });
const data = activitySample(ACTIVITY_SAMPLE_RANGE, 'normal');
const samplePeriod = (range: ActivityDateRange) => ({ range, today: ACTIVITY_SAMPLE_TODAY, onRange() {} });
async function render(report: ActivityViewState = data, onExport?: (format: 'csv' | 'xlsx') => void | Promise<void>) {
  if (!root) { const host = document.createElement('div'); document.body.append(host); root = createRoot(host); }
  await act(async () => root?.render(createElement(ActivityView, { data: report, period: samplePeriod(ACTIVITY_SAMPLE_RANGE), onExport })));
}
const button = () => { const found = [...document.querySelectorAll('button')].find(button => button.textContent === 'Export'); assert(found); return found; };
it('exports CSV exactly once while pending and retains refusal feedback', async () => {
  let reject!: () => void;
  const onExport = vi.fn(() => new Promise<void>((_, fail) => { reject = () => fail(new Error('refused')); }));
  await render(data, onExport); await act(async () => button().click());
  assert.equal(button().getAttribute('aria-disabled'), 'true');
  assert.equal(button().getAttribute('aria-busy'), 'true');
  await act(async () => button().click()); assert.deepEqual(onExport.mock.calls, [['csv']]);
  await act(async () => reject()); assert.match(document.body.textContent, /CSV export unavailable/);
  assert.equal(button().hasAttribute('aria-disabled'), false);
});
it('ignores a late refusal from a replaced report and disables missing authority', async () => {
  let reject!: () => void;
  await render(data, () => new Promise<void>((_, fail) => { reject = () => fail(new Error('late')); }));
  await act(async () => button().click());
  await render(activitySample(ACTIVITY_SAMPLE_RANGE, 'empty'));
  await act(async () => reject()); assert.doesNotMatch(document.body.textContent, /CSV export unavailable/);
  for (const report of [{ state: 'loading' }, { state: 'unavailable', reason: 'Unavailable' }, data] as const) {
    await render(report);
    assert.equal(button().getAttribute('aria-disabled'), 'true');
  }
});
it('supports the existing synchronous export callback', async () => {
  const onExport = vi.fn(); await render(data, onExport); await act(async () => button().click()); assert.deepEqual(onExport.mock.calls, [['csv']]);
  assert.equal(button().hasAttribute('aria-disabled'), false);
});
it('the mock report refuses export visibly without starting a download', async () => {
  await render();
  await act(async () => root?.render(createElement(ActivityReport, { useReport: useActivitySampleReport, today: ACTIVITY_SAMPLE_TODAY, range: activityRangeValue(ACTIVITY_SAMPLE_RANGE), onRange() {} })));
  await act(async () => button().click());
  assert.ok(document.body.textContent.includes(ERROR_CATALOG.DASHBOARD_READ_FAILED.text));
  assert.equal(document.querySelectorAll('a[download]').length, 0);
});
it('resets the workflow filter to All when the selected workflow leaves the period', async () => {
  const loaded = (report: typeof data) => report;
  if (data.state !== 'loaded') throw new Error('sample not loaded');
  const [first, second] = data.report.analytics.workflows;
  assert(first && second);
  await render(data);
  const trigger = [...document.querySelectorAll('button')].find(item => item.textContent === 'All workflows'); assert(trigger);
  await act(async () => { trigger.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' })); });
  const option = [...document.querySelectorAll('[role="menuitemradio"]')].find(item => item.textContent === first.label) as HTMLElement | undefined; assert(option);
  await act(async () => option.click());
  assert(![...document.querySelectorAll('button')].some(item => item.textContent === 'All workflows'));
  await render(loaded({ ...data, report: { ...data.report, analytics: { ...data.report.analytics, workflows: [second] } } }));
  assert([...document.querySelectorAll('button')].some(item => item.textContent === 'All workflows'));
  assert.doesNotMatch(document.body.textContent, /No finished runs in this period/);
});
const figure = (label: string) => Number([...document.querySelectorAll('section[aria-label="Runs"] dl dt')].find(item => item.textContent?.endsWith(label))?.nextElementSibling?.querySelector('span')?.textContent);

it('counts the chart\'s runs in the header and does not announce open runs', async () => {
  if (data.state !== 'loaded') throw new Error('sample not loaded');
  const [first] = data.report.analytics.workflows; assert(first);
  await render({ ...data, report: { ...data.report, analytics: { ...data.report.analytics, running: 1, workflows: [{ ...first, done: 0, failed: 0, attention: 1 }] } } });
  assert.equal(figure('Runs'), 1);
  assert.doesNotMatch(document.querySelector('section[aria-label="Runs"] dl')?.textContent ?? '', /open now/);
});
const days = (count: number) => Array.from({ length: count }, (_, index) => `2026-09-${String(20 + index)}`);
const withAssistant = (messages: readonly number[], proposed: readonly number[]): ActivityViewState => {
  if (data.state !== 'loaded') throw new Error('sample not loaded');
  return { ...data, report: { ...data.report, analytics: { ...data.report.analytics, assistant: {
    messages: days(7).map((date, index) => ({ date, count: messages[index] ?? 0 })), actions: days(7).map((date, index) => ({ date, proposed: proposed[index] ?? 0 })) } } } };
};
const headings = () => [...document.querySelectorAll('h2, h3')].map(item => item.textContent);
it('draws Messages and Proposed actions under Assistant, with the served counts', async () => {
  await render(withAssistant([1, 2, 3, 0, 0, 4, 5], [0, 1, 0, 0, 2, 0, 0]));
  assert.deepEqual(headings().filter(text => text !== 'Analytics'), ['Workflows', 'Assistant']);
  const messages = document.querySelector('figure[aria-label="Messages per day"]'); assert(messages);
  assert.match(messages.textContent ?? '', /Messages\s*15/);
  assert.deepEqual([...messages.querySelectorAll('table tbody tr')].map(row => row.lastElementChild?.textContent), ['1', '2', '3', '0', '0', '4', '5']);
  const actions = document.querySelector('figure[aria-label="Proposed actions per day"]'); assert(actions);
  assert.match(actions.textContent ?? '', /Proposed actions\s*3/);
  assert.deepEqual([...actions.querySelectorAll('table tbody tr')].map(row => row.lastElementChild?.textContent), ['0', '1', '0', '0', '2', '0', '0']);
});
it('shows no tools section and no not-recorded line, since neither is recorded', async () => {
  await render(withAssistant([1], [1]));
  assert.equal(headings().includes('Tools used'), false);
  assert.equal(document.querySelector('figure[aria-label="Tool calls per day"]') === null, true);
  assert.doesNotMatch(document.body.textContent, /not recorded yet/);
});
it('shows Assistant empty when the range has no assistant use', async () => {
  await render(withAssistant([], []));
  assert.match(document.body.textContent, /No assistant use in this period/);
  assert.doesNotMatch(document.body.textContent, /not recorded yet/);
  assert.equal(document.querySelector('figure[aria-label="Messages per day"]') === null, true);
  assert.equal(document.querySelector('figure[aria-label="Proposed actions per day"]') === null, true);
});

it('draws the Runs chart and the Workflows table', async () => {
  await render(withAssistant([1], [1]));
  assert(figure('Runs') > 0);
  assert(document.querySelector('figure[aria-label="Runs per day"]'));
  assert(document.querySelector('table[aria-label="Workflows"]'));
});

it('offers one Retry beneath a plain sentence when the report cannot be shown', async () => {
  const onRetry = vi.fn();
  if (!root) { const host = document.createElement('div'); document.body.append(host); root = createRoot(host); }
  const view = root;
  await act(async () => view.render(createElement(ActivityView, { data: { state: 'unavailable', reason: 'x' }, period: samplePeriod(ACTIVITY_SAMPLE_RANGE), onRetry })));
  const retries = [...document.querySelectorAll('button')].filter(item => item.textContent === 'Retry');
  assert.equal(retries.length, 1);
  assert.match(document.body.textContent, /Couldn't load Analytics\./);
  assert.doesNotMatch(document.body.textContent, /Copy details/);
  await act(async () => retries[0]?.click()); assert.equal(onRetry.mock.calls.length, 1);
});

it('says one plain sentence for an empty period and keeps the period control', async () => {
  await render(activitySample(ACTIVITY_SAMPLE_RANGE, 'empty'));
  assert.match(document.body.textContent, /No runs in this period/);
  assert.doesNotMatch(document.body.textContent, /0 runs in this period|Open a row to see what went wrong/);
  assert([...document.querySelectorAll('fieldset legend')].some(item => item.textContent === 'Report period'));
  assert.equal(button().getAttribute('aria-disabled'), 'true');
  assert.match(document.querySelector('[class*="min-h-[60vh]"]')?.textContent ?? '', /No runs in this period/);
});

it('says typical run time in the Analytics description and shows Needs attention in amber', async () => {
  await render();
  assert.match(document.body.textContent, /Run results and typical run time over a period\./);
  assert.doesNotMatch(document.body.textContent, /time saved/);
  const attention = [...document.querySelectorAll('section[aria-label="Runs"] dl dt')].find(item => item.textContent?.endsWith('Needs attention'));
  assert(attention);
  for (const marker of document.querySelectorAll('section[aria-label="Runs"] dl dt [role="img"]')) {
    assert.ok(marker.closest('[aria-hidden="true"]'), 'the adjacent metric label names the value');
  }
  assert.equal(attention.querySelector('[role="img"]')?.getAttribute('aria-label'), dsStatusAccessibleName('parked'));
});

it('a bad range keeps the period control and never echoes the raw value', async () => {
  await render();
  await act(async () => root?.render(createElement(ActivityReport, { useReport: useActivitySampleReport, today: ACTIVITY_SAMPLE_TODAY, range: 'not-a-range', onRange() {} })));
  assert.doesNotMatch(document.body.textContent, /not-a-range/);
  assert.match(document.body.textContent, /That date range is not valid/);
  assert(['7d', '30d', '90d'].every(value => document.querySelector(`fieldset input[type="radio"][value="${value}"]`)));
});

it('lists only workflows with a finished run in the period', async () => {
  if (data.state !== 'loaded') throw new Error('sample not loaded');
  const [first, second] = data.report.analytics.workflows; assert(first && second);
  const empty = { ...first, id: 'empty', label: 'Empty workflow', done: 0, failed: 0, attention: 0, typicalSeconds: 407 };
  await render({ ...data, report: { ...data.report, analytics: { ...data.report.analytics, workflows: [empty, { ...second, typicalSeconds: 90 }] } } });
  const rows = [...document.querySelectorAll('table[aria-label="Workflows"] tbody tr')];
  assert.equal(rows.length, 1); assert.match(rows[0]?.textContent ?? '', new RegExp(second.label));
});

it('while the report loads, shows a busy region and no guessed sections', async () => {
  await render({ state: 'loading' });
  const frame = document.querySelector('[role="status"][aria-busy="true"][aria-label="Loading analytics report"]');
  assert(frame);
  assert.equal(frame.childElementCount, 0);
  assert.equal(document.querySelector('[data-slot="skeleton"]') === null, true);
});

const openRuns = () => [...document.querySelectorAll('button')].filter(link => link.textContent?.includes('Open runs'));
it('while another range loads, keeps the last report under its own period with Export and Open runs locked', async () => {
  if (!root) { const host = document.createElement('div'); document.body.append(host); root = createRoot(host); }
  const next = { from: '2026-01-01', to: '2026-01-07' };
  const opened: unknown[] = [];
  const props = { data, onExport: vi.fn(), browsing: { selection: null, onSelection(browse: unknown) { opened.push(browse); } } };
  await act(async () => root?.render(createElement(ActivityView, { ...props, period: samplePeriod(ACTIVITY_SAMPLE_RANGE) })));
  const expand = document.querySelector<HTMLButtonElement>('table[aria-label="Workflows"] button[aria-expanded="false"]'); assert(expand);
  await act(async () => expand.click());
  const [link] = openRuns(); assert(link);
  assert.equal(link.disabled, false);
  await act(async () => link.click());
  assert.equal(opened.length, 1);
  assert.equal(document.querySelector('[data-analytics-reading] > *') === null, true);
  assert.equal(button().hasAttribute('aria-disabled'), false);
  await act(async () => root?.render(createElement(ActivityView, { ...props, period: samplePeriod(next), blocked: true, reading: true })));
  assert(document.querySelector('table[aria-label="Workflows"] button[aria-expanded="true"]'));
  assert.deepEqual(openRuns().map(run => run === link), [true]);
  assert.equal(link.disabled, true);
  await act(async () => link.click());
  assert.equal(opened.length, 1);
  assert.equal(button().getAttribute('aria-disabled'), 'true');
  await act(async () => button().click());
  assert.equal(props.onExport.mock.calls.length, 0);
  const spinner = document.querySelector('[data-analytics-reading] > *'); assert(spinner);
  const slot = spinner.parentElement; const nextButton = document.querySelector('[aria-label="Next period"]'); assert(slot && nextButton);
  assert(nextButton.compareDocumentPosition(slot) & Node.DOCUMENT_POSITION_FOLLOWING);
  assert.equal(nextButton.parentElement?.contains(slot), false);
  assert.doesNotMatch(document.body.textContent, /Updating/);
  assert(spinner.classList.contains('invisible'));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
  assert.equal(spinner.classList.contains('invisible'), false);
  assert.match(document.body.textContent, new RegExp(analyticsPeriodLabel(ACTIVITY_SAMPLE_RANGE)));
  assert.doesNotMatch(document.body.textContent, new RegExp(analyticsPeriodLabel(next)));
  assert.equal(document.querySelector('[aria-label="Loading analytics report"]') === null, true);
  await act(async () => root?.render(createElement(ActivityView, { ...props, period: samplePeriod(ACTIVITY_SAMPLE_RANGE) })));
  assert.deepEqual(openRuns().map(run => run === link), [true]);
  assert.equal(link.getAttribute('aria-disabled'), null);
  await act(async () => link.click());
  assert.equal(opened.length, 2);
});

it('a held empty report names its own period until the chosen period arrives', async () => {
  if (!root) { const host = document.createElement('div'); document.body.append(host); root = createRoot(host); }
  const next = { from: '2026-09-01', to: '2026-09-07' };
  const empty = activitySample(ACTIVITY_SAMPLE_RANGE, 'empty');
  await act(async () => root?.render(createElement(ActivityView, { data: empty, period: samplePeriod(ACTIVITY_SAMPLE_RANGE) })));
  assert.match(document.body.textContent, /No runs in this periodPick another period/);
  await act(async () => root?.render(createElement(ActivityView, { data: empty, period: samplePeriod(next), blocked: true })));
  assert.match(document.body.textContent, new RegExp(`No runs in this period.*${analyticsPeriodLabel(ACTIVITY_SAMPLE_RANGE)}`));
  await act(async () => root?.render(createElement(ActivityView, { data: activitySample(next, 'empty'), period: samplePeriod(next) })));
  assert.match(document.body.textContent, /No runs in this period/);
  assert.doesNotMatch(document.body.textContent, new RegExp(analyticsPeriodLabel(ACTIVITY_SAMPLE_RANGE)));
});

it('agrees on one run total across the Runs figure, the status figures and the table for the seeded day', async () => {
  await render(data);
  const legend = figure('Done') + figure('Failed') + figure('Needs attention');
  const table = [...document.querySelectorAll('table[aria-label="Workflows"] tbody tr:not([data-open]) td:nth-child(3)')].reduce((n, cell) => n + Number(cell.textContent), 0);
  assert.equal(figure('Runs'), legend);
  assert.equal(legend, table);
  assert(legend > 0);
  await act(async () => (document.querySelector('button[aria-expanded]') as HTMLButtonElement).click());
  assert.doesNotMatch(document.body.textContent ?? '', /Waiting/);
  assert.match(document.body.textContent ?? '', /Needs attention/);
});

it('opens runs with a real button', async () => {
  await render(data);
  assert.equal(document.querySelector('a[href="#"]') === null, true);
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
  assert.match(analyticsAlert(probe.host), /Couldn't load Analytics/);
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
  assert.match(analyticsAlert(host), /Couldn't load Analytics/);
  await pressRetry(host);
  const region = host.querySelector('[aria-label="Analytics results"]');
  assert.ok(region);
  assert.equal(document.activeElement === region, true);
  const period = host.querySelector<HTMLButtonElement>('[aria-label="Previous period"]')!;
  focusBeforeRepeatedFailure(mode, period);
  await act(async () => second.reject(new Error("synthetic repeated failure")));
  assert.match(analyticsAlert(host), /Couldn't load Analytics/);
  assert.equal(document.activeElement === repeatedFailureFocus(mode, period, () => retryButton(host)), true);
  await pressRetry(host);
  const leaving = refocusAfterRetry(mode, period, outside);
  if (mode === "leave view") await leaving;
  await act(async () => third.resolve(selected));
  const settled = settleRetryFocus({ mode, host, region, period, outside, client, reads, refresh, selected });
  if (settled) await settled;
});

it("keeps the Runs heading available on keyboard retry and leaves subsequent focus alone", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const outside = document.body.appendChild(document.createElement("button"));
  root = createRoot(host);
  const onRetry = vi.fn();
  const renderRuns = (browse?: { state: "unavailable"; reason: string }) => act(async () => {
    root?.render(createElement(ActivityView, { data, period: samplePeriod(ACTIVITY_SAMPLE_RANGE), onRetry,
      browsing: { selection: { metric: "completed", page: 0 }, onSelection() {}, browse } }));
  });
  await renderRuns({ state: "unavailable", reason: "Synthetic read failure" });
  const heading = host.querySelector('[aria-label="Analytics runs"] h2');
  assert.ok(heading);
  const retry = [...host.querySelectorAll("button")].find(button => button.textContent === "Retry");
  assert.ok(retry);
  await act(async () => {
    retry.focus();
    retry.click();
  });
  assert.equal(onRetry.mock.calls.length, 1);
  assert.equal(document.activeElement === heading, true);
  outside.focus();
  await renderRuns();
  assert.equal(document.activeElement === outside, true);
  assert.equal(host.querySelector('[aria-label="Analytics runs"] h2') === heading, true);
  assert.ok(host.querySelector('[aria-label="Search runs"]'));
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
  assert.match(analyticsAlert(host), /Couldn't load Analytics/);
  assert.equal(host.querySelector('[aria-label="Analytics runs"]') === null, true);
  await pressRetry(host);
  const region = host.querySelector('[aria-label="Analytics results"]');
  assert.ok(region);
  assert.equal(document.activeElement === region, true);
  const destination = mode === "focus temporary toolbar" ? host.querySelector<HTMLButtonElement>('[aria-label="Previous period"]')! : outside;
  if (mode !== "stay in results") destination.focus();
  assert.equal(document.activeElement === (mode === "stay in results" ? region : destination), true);
  await act(async () => second.resolve(selected));
  assert.equal(document.activeElement === (mode === "move outside" ? outside : region), true);
  assert.ok(region.matches('section[tabindex="-1"].ds-focus'));
  assert.ok(region.querySelector<HTMLInputElement>('input[aria-label="Search runs"]')?.tabIndex === 0);
});
