// @vitest-environment jsdom
import { dsStatusAccessibleName } from '../../../../src/dashboard/ds/primitives/status-model.js';
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, it, vi } from 'vitest';
import { ViewNavigationContext, type ViewRoute } from "../../../../src/dashboard/app/navigation/view-route-model.js";
import { ActivityReport } from '../../../../src/dashboard/surfaces/activity/activity.js';
import { ActivityView } from '../../../../src/dashboard/surfaces/activity/activity-view.js';
import { activityRangeValue, type ActivityDateRange } from '../../../../src/dashboard/surfaces/activity/activity-model.js';
import { ACTIVITY_SAMPLE_RANGE, ACTIVITY_SAMPLE_TODAY, activitySample, useActivitySampleReport } from '../../../support/fixtures/dashboard/activity-sample.js';
import { analyticsPeriodLabel } from '../../../../src/dashboard/surfaces/activity/analytics-model.js';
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
  await act(async () => reject());
  assert.match(document.body.textContent, /Could not export report/);
  assert.equal(button().hasAttribute('aria-disabled'), false);
});
it('ignores a late refusal from a replaced report and disables missing authority', async () => {
  let reject!: () => void;
  await render(data, () => new Promise<void>((_, fail) => { reject = () => fail(new Error('late')); }));
  await act(async () => button().click());
  await render(activitySample(ACTIVITY_SAMPLE_RANGE, 'empty'));
  await act(async () => reject());
  assert.doesNotMatch(document.body.textContent, /Could not export report/);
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
  assert.match(document.body.textContent, /Could not export report/);
  assert.equal(document.querySelectorAll('a[download]').length, 0);
});
it('resets the workflow filter to All when the selected workflow leaves the period', async () => {
  const loaded = (report: typeof data) => report;
  if (data.state !== 'loaded') throw new Error('sample not loaded');
  const [first, second] = data.report.analytics.workflows;
  assert(first && second);
  await render(data);
  const trigger = [...document.querySelectorAll('[aria-label="Runs history"] button')].find(item => item.textContent === 'All workflows');
  assert(trigger);
  await act(async () => { trigger.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' })); });
  const option = [...document.querySelectorAll('[role="menuitemradio"]')].find(item => item.textContent === first.label) as HTMLElement | undefined; assert(option);
  await act(async () => option.click());
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert(![...document.querySelectorAll('[aria-label="Runs history"] button')].some(item => item.textContent === 'All workflows'));
  await render(loaded({ ...data, report: { ...data.report, analytics: { ...data.report.analytics, workflows: [second] } } }));
  assert([...document.querySelectorAll('[aria-label="Runs history"] button')].some(item => item.textContent === 'All workflows'));
  assert.doesNotMatch(document.body.textContent, /No finished runs in this period/);
});
const figure = (label: string) => Number([...document.querySelectorAll('section[aria-label="Runs"] dl dt')].find(item => item.textContent?.endsWith(label))?.nextElementSibling?.querySelector('span')?.textContent);
it('counts the chart\'s runs below the plot and does not announce open runs', async () => {
  if (data.state !== 'loaded') throw new Error('sample not loaded');
  const [first] = data.report.analytics.workflows; assert(first);
  await render({ ...data, report: { ...data.report, analytics: { ...data.report.analytics, running: 1, workflows: [{ ...first, done: 0, failed: 0, attention: 1 }] } } });
  assert.equal(figure('Runs'), 1);
  const plot = document.querySelector('[role="grid"][aria-label="Runs per day"]');
  const legend = document.querySelector('section[aria-label="Runs"] dl');
  assert(plot && legend);
  assert(plot.compareDocumentPosition(legend) & Node.DOCUMENT_POSITION_FOLLOWING);
  assert.deepEqual([...legend.querySelectorAll('dt')].map(term => term.textContent), ['Runs', 'Done', 'Failed', 'Needs attention', 'Typical time']);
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
  assert.deepEqual(headings().filter(text => text !== 'Analytics'), ['Run history', 'Workflows', 'Assistant']);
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
  assert(document.querySelector('[role="grid"][aria-label="Runs per day"] [role="row"] [role="gridcell"][tabindex="0"]'));
  assert(document.querySelector('table[aria-label="Workflows"]'));
});

it('offers one Retry beneath a plain sentence when the report cannot be shown', async () => {
  const onRetry = vi.fn();
  if (!root) { const host = document.createElement('div'); document.body.append(host); root = createRoot(host); }
  const view = root;
  await act(async () => view.render(createElement(ActivityView, { data: { state: 'unavailable', reason: 'x' }, period: samplePeriod(ACTIVITY_SAMPLE_RANGE), onRetry })));
  const retries = [...document.querySelectorAll('button')].filter(item => item.textContent === 'Retry');
  assert.equal(retries.length, 1);
  assert.match(document.body.textContent, /Could not load Analytics/);
  assert.doesNotMatch(document.body.textContent, /Copy details/);
  await act(async () => retries[0]?.click()); assert.equal(onRetry.mock.calls.length, 1);
});

it('says one plain sentence for an empty period and keeps the period control', async () => {
  await render(activitySample(ACTIVITY_SAMPLE_RANGE, 'empty'));
  assert.match(document.body.textContent, /No runs in this period/);
  assert.doesNotMatch(document.body.textContent, /0 runs in this period|Open a row to see what went wrong/);
  assert(document.querySelector('[aria-label="Runs history"] input[value="Last 7 days"]:checked'));
  assert.equal(button().getAttribute('aria-disabled'), 'true');
  assert.match(document.querySelector('[class*="min-h-[60vh]"]')?.textContent ?? '', /No runs in this period/);
});

it('heads Analytics with its title alone and shows Needs attention in amber', async () => {
  await render();
  assert.equal(document.querySelector('.ds-page-heading-copy')?.textContent, 'Analytics');
  assert.doesNotMatch(document.body.textContent, /time saved/);
  const attention = [...document.querySelectorAll('section[aria-label="Runs"] dl dt')].find(item => item.textContent?.endsWith('Needs attention'));
  assert(attention);
  for (const marker of document.querySelectorAll('section[aria-label="Runs"] dl dt [role="img"]')) {
    assert.ok(marker.closest('[aria-hidden="true"]'), 'the adjacent metric label names the value');
  }
  assert.equal(attention.querySelector('[role="img"]')?.getAttribute('aria-label'), dsStatusAccessibleName('parked'));
});

it.each(['not-a-range', '2026-09-20..2026-09-21..not-a-range'])('a bad range %s keeps the period control and never echoes the raw value', async range => {
  await render();
  await act(async () => root?.render(createElement(ActivityReport, { useReport: useActivitySampleReport, today: ACTIVITY_SAMPLE_TODAY, range, onRange() {} })));
  assert.doesNotMatch(document.body.textContent, /not-a-range/);
  assert.equal(document.querySelector('[role="status"]')?.textContent, 'Choose both dates');
  assert.doesNotMatch(document.body.textContent, /Choose a valid date range/u);
  assert(document.querySelector('[aria-label="Runs history"] button[aria-label="Custom date Dates"]'));
});

it('lists only workflows with a finished run in the period', async () => {
  if (data.state !== 'loaded') throw new Error('sample not loaded');
  const [first, second] = data.report.analytics.workflows; assert(first && second);
  const empty = { ...first, id: 'empty', label: 'Empty workflow', done: 0, failed: 0, attention: 0, typicalSeconds: 407 };
  await render({ ...data, report: { ...data.report, analytics: { ...data.report.analytics, workflows: [empty, { ...second, typicalSeconds: 90 }] } } });
  const rows = [...document.querySelectorAll('table[aria-label="Workflows"] tbody tr')];
  assert.equal(rows.length, 1); assert.match(rows[0]?.textContent ?? '', new RegExp(second.label));
});

it('shows attention counts alongside failures and opens the complete workflow breakdown', async () => {
  if (data.state !== 'loaded') throw new Error('sample not loaded');
  const [first] = data.report.analytics.workflows;
  assert(first);
  const row = {
    ...first, done: 5, failed: 2, attention: 1, typicalSeconds: 90, failedAt: [{ label: 'Read record', runs: 2 }],
    days: [
      { date: '2026-09-20', done: 3, failed: 0, attention: 1, seconds: 90 },
      { date: '2026-09-26', done: 2, failed: 2, attention: 0, seconds: 90 },
    ],
  };
  await render({ ...data, report: { ...data.report, analytics: { ...data.report.analytics, typicalSeconds: 90, workflows: [row] } } });
  const cells = document.querySelectorAll('[role="grid"][aria-label="Runs per day"] [role="gridcell"]');
  assert.deepEqual([...cells].map(cell => cell.getAttribute('aria-label')), [
    'Sun 20: Done 3 · Failed 0 · Needs attention 1',
    ...['Mon 21', 'Tue 22', 'Wed 23', 'Thu 24', 'Fri 25'].map(day => `${day}: Done 0 · Failed 0 · Needs attention 0`),
    'Sat 26: Done 2 · Failed 2 · Needs attention 0',
  ]);
  assert.deepEqual(['Done', 'Failed', 'Needs attention', 'Runs'].map(figure), [5, 2, 1, 8]);
  const shares = document.querySelectorAll('section[aria-label="Runs"] dd > span:last-child:not(:only-child)');
  assert.deepEqual([...shares].map(share => share.textContent), ['63%', '25%', '13%']);
  const table = document.querySelector('table[aria-label="Workflows"]');
  const toggle = table?.querySelector<HTMLButtonElement>('button[aria-expanded="false"]');
  assert(table && toggle);
  assert.deepEqual([...table.querySelectorAll('th')].map(cell => cell.textContent),
    ['Details', 'Workflow', 'Runs', 'Done', 'Failed', 'Needs attention', 'Typical time']);
  assert.deepEqual([...table.querySelectorAll('tbody td')].slice(2, 6).map(cell => cell.textContent), ['8', '63%', '2', '1']);
  await act(async () => toggle.click());
  const details = table.querySelector('tbody tr:last-child');
  assert(details);
  assert.deepEqual([...details.querySelectorAll('dt')].map(term => term.textContent), ['Done', 'Failed', 'Needs attention', 'Read record']);
  assert.deepEqual([...details.querySelectorAll('dd')].map(value => value.textContent), ['5 · 63%', '2 · 25%', '1 · 13%', '2']);
  assert.match(details.textContent ?? '', /Failed at/);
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
  const slot = spinner.parentElement;
  const dates = document.querySelector('[aria-label="Runs history"] button[aria-label$=" Dates"]');
  assert(slot && dates);
  assert(dates.compareDocumentPosition(slot) & Node.DOCUMENT_POSITION_FOLLOWING);
  assert.equal(dates.parentElement?.contains(slot), false);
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
  assert.equal(document.querySelector('[class*="min-h-[60vh]"]')?.textContent, 'No runs in this period');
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

it("keeps typed search out of navigation and restores it on Back from Logs", async () => {
  await render();
  const update = vi.fn<(patch: Partial<ViewRoute>) => void>();
  const list = { metric: "completed", page: 0 } as const;
  const show = (activityBrowse: ViewRoute["activityBrowse"]) => act(async () => {
    const value = { view: { activityBrowse }, start: false, setStart() {}, update };
    root?.render(createElement(ViewNavigationContext.Provider, { value }, createElement(ActivityReport, {
      useReport: useActivitySampleReport, today: ACTIVITY_SAMPLE_TODAY, range: activityRangeValue(ACTIVITY_SAMPLE_RANGE), onRange() {},
    })));
  });
  await show(list);
  const search = () => document.querySelector<HTMLInputElement>('input[aria-label="Search runs"]');
  const input = search();
  assert.ok(input);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "Jordan");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  assert.equal(search()?.value, "Jordan");
  const link = document.querySelector<HTMLAnchorElement>('a[aria-label^="Open logs for Jordan"]');
  assert.ok(link);
  await act(async () => link.click());
  const logs = update.mock.lastCall?.[0].activityBrowse;
  assert.ok(logs?.run);
  assert.doesNotMatch(JSON.stringify(update.mock.calls), /Jordan|query/u);
  await show(logs);
  assert.ok(search() === null);
  await show(list);
  assert.equal(search()?.value, "Jordan");
});

it('labels the first, middle and last days of a month while keeping every day navigable', async () => {
  const range = { from: '2026-08-28', to: ACTIVITY_SAMPLE_TODAY };
  await render();
  await act(async () => root?.render(createElement(ActivityView, { data: activitySample(range, 'normal'), period: samplePeriod(range) })));
  const chart = document.querySelector('figure[aria-label="Runs per day"]');
  assert(chart);
  const cells = [...chart.querySelectorAll<HTMLElement>('[role="gridcell"]')];
  assert.equal(cells.length, 30);
  assert.equal(chart.querySelectorAll('tbody tr').length, 30);
  assert.deepEqual(cells.map(cell => cell.textContent).filter(Boolean), ['Aug 28', 'Sep 12', 'Sep 26']);
  const first = cells[0];
  assert(first);
  await act(async () => first.focus());
  await act(async () => first.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })));
  assert.ok(document.activeElement === cells[29]);
  assert.equal(document.querySelector('[aria-label="Runs history"] [data-analytics-period]')?.textContent, 'Sep 26, 2026');
  assert.ok(!chart.querySelector('.ds-chart-tip, .ds-chart-guide'));
  assert.equal(figure('Runs'), 8);
});

it("keeps a keyboard stop in the runs chart after shortening the period", async () => {
  await render();
  const last = document.querySelector<HTMLElement>('[aria-label="Runs per day"] [role="gridcell"]:last-child');
  assert.ok(last);
  await act(async () => last.focus());
  const range = { from: ACTIVITY_SAMPLE_TODAY, to: ACTIVITY_SAMPLE_TODAY };
  await act(async () => root?.render(createElement(ActivityView, { data: activitySample(range, "normal"), period: samplePeriod(range) })));
  const cells = document.querySelectorAll('[role="grid"][aria-label="Runs per day"] [role="gridcell"]');
  assert.equal(cells.length, 1);
  assert.equal(cells[0]?.getAttribute("aria-selected"), "false");
  assert.equal(cells[0]?.getAttribute("tabindex"), "0");
  assert.ok(document.querySelector(".ds-chart-tip") === null);
});
