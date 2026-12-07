import { vi } from "vitest";
// @vitest-environment jsdom
import assert_m0 from 'node:assert/strict';
import { readFileSync as readFileSync_m1 } from "node:fs";
import { resolve as resolve_m1 } from "node:path";
import { TooltipProvider as TooltipProvider_m0 } from '../../../../src/dashboard/ds/ui.js';
import { act as act_m0,createElement as createElement_m0 } from 'react';
import { createRoot as createRoot_m0 } from 'react-dom/client';
import { afterEach as afterEach_m0,beforeEach as beforeEach_m0,describe as describe_m0,describe as describe_m1,expect as expect_m1,it as it_m0,it as it_m1 } from 'vitest';
import { LogPanel as LogPanel_m0 } from '../../../../src/dashboard/surfaces/run-detail/log-panel.js';
import type { LogStep as LogStep_m0 } from '../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js';
import { FilingAttemptLinks, MemberRunControls } from '../../../../src/dashboard/surfaces/run-detail/logs/log-member-controls.js';
import type { DashboardActionHandler } from '../../../../src/dashboard/surfaces/shared/actions/actions.js';
import { QueueSurfaceWireSchema } from '../../../../src/models/dashboard/projection.js';
import type { RunDetailWire } from '../../../../src/models/dashboard/run-detail.js';
import { createDashboardModelFixtures } from '../../../support/helpers/dashboard-model-fixtures.js';
import { queueParentFixture } from '../../../support/helpers/dashboard/queue-parent-fixture.js';
import { RowRevisionSchema } from '../../../../src/models/dashboard/primitives.js';
import { LocalDateSchema, PositiveIntSchema, RunIdSchema } from '../../../../src/rules/identity/ids.js';


{


const steps: readonly LogStep_m0[] = [{ id: 'review', title: 'Employee match', time: '09:10:00', entries: [{ id: 'match', kind: 'decision', time: '09:10:00', decision: { state: 'review', title: 'Review identity' } }] }];

const _beforeEachFixture0 = () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0));
  vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
};
const _afterEachFixture1 = () => vi.unstubAllGlobals();
const typeInto = (input: HTMLInputElement, text: string) => act_m0(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});

describe_m0('compact run headers', () => {
beforeEach_m0(_beforeEachFixture0);
afterEach_m0(_afterEachFixture1);

  it_m0('clears a log search and focuses the decision without executing it', async () => {
    const host = document.createElement('div'); document.body.append(host);
    const root = createRoot_m0(host); const decision = vi.fn();
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
    const scroll = vi.fn(); Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scroll });
    try {
      const hiddenHeadingSteps = [{ ...steps[0], header: false, entries: [{ kind: 'note' as const, id: 'before-match', time: '09:09:00', message: 'Identity read finished.' }, ...steps[0].entries] }];
      await act_m0(async () => root.render(createElement_m0(TooltipProvider_m0, null, createElement_m0(LogPanel_m0, { title: 'Jordan', steps: hiddenHeadingSteps, timeline: [], onDecision: decision }))));
      const press = async (input: HTMLInputElement, key: string, shiftKey = false) => act_m0(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true })); await new Promise(resolve => setTimeout(resolve, 10)); });
      assert_m0(host.querySelector('footer') === null, 'the log has no footer row');
      const openSearch = host.querySelector<HTMLButtonElement>('button[aria-label="Search logs"]'); assert_m0(openSearch);
      await act_m0(async () => openSearch.click());
      const search = host.querySelector<HTMLInputElement>('input[aria-label="Search logs"]'); assert_m0(search);
      assert_m0(document.activeElement === search, 'opening search focuses the field');
      await typeInto(search, 'identity');
      assert_m0.match(host.querySelector('[role="search"]')?.textContent ?? '', /1 of 2/);
      await press(search, 'Enter');
      assert_m0.match(host.querySelector('[role="search"]')?.textContent ?? '', /2 of 2/);
      await press(search, 'Enter', true);
      assert_m0.match(host.querySelector('[role="search"]')?.textContent ?? '', /1 of 2/);
      await typeInto(search, 'no match');
      assert_m0.match(host.querySelector('[role="search"]')?.textContent ?? '', /No matches/);
      assert_m0.equal(host.querySelectorAll('section[class*="opacity-45"]').length, 0, 'nothing dims when nothing matches');
      await press(search, 'Escape');
      assert_m0(host.querySelector('input[aria-label="Search logs"]') === null, 'Escape closes the search');
      assert_m0.equal(document.activeElement?.getAttribute('aria-label'), 'Search logs', 'focus returns to the search icon');
      const review = [...host.querySelectorAll('button')].find(button => button.textContent === 'Review'); assert_m0(review);
      await act_m0(async () => { review.click(); await new Promise(resolve => setTimeout(resolve, 40)); });
      assert_m0.equal(document.activeElement?.tagName, 'FORM');
      assert_m0.equal(document.activeElement?.getAttribute('aria-label'), 'Review identity');
      assert_m0.equal(document.activeElement?.closest('.sr-only') === null, true);
      assert_m0.equal(scroll.mock.calls.length, 0); assert_m0.equal(decision.mock.calls.length, 0);
      assert_m0.equal(host.querySelector('[aria-label="Run context"]') === null, true);
      assert_m0.equal(host.querySelector('h2')?.textContent, 'Jordan');
      assert_m0.doesNotMatch(host.querySelector('header')?.textContent ?? '', /PL00000001|Attempt #|Elapsed/);
      await act_m0(async () => root.render(createElement_m0(TooltipProvider_m0, null, createElement_m0(LogPanel_m0, { title: 'Jordan', steps, timeline: [], content: createElement_m0('div', null, 'Editable records') }))));
      assert_m0.equal([...host.querySelectorAll('button')].filter(button => button.textContent === 'Review').length, 0);
    } finally { await act_m0(async () => root.unmount()); host.remove(); if (descriptor) Object.defineProperty(Element.prototype, 'scrollIntoView', descriptor); else Reflect.deleteProperty(Element.prototype, 'scrollIntoView'); }
  });

  it_m0('opens the current OnBase filing on its own day while preserving the earlier attempt', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot_m0(host);
    const original = RunIdSchema.parse('be50ab72-e0ca-4e76-8a58-43b30049a360');
    const current = RunIdSchema.parse('33a627de-084a-4b79-a019-766fbc0051bf');
    const history = { currentRunId: current, stopAllowed: true, attempts: [
      { runId: original, partitionDay: LocalDateSchema.parse('2026-12-03'), attempt: PositiveIntSchema.parse(1), version: RowRevisionSchema.parse(5) },
      { runId: current, partitionDay: LocalDateSchema.parse('2026-12-04'), attempt: PositiveIntSchema.parse(2), version: RowRevisionSchema.parse(1) },
    ] };
    const failure = { id: 'filing', title: 'Import to OnBase', time: '09:10:00', entries: [
      { id: 'error', kind: 'note' as const, time: '09:10:00', message: 'OnBase session unavailable.' },
    ] };
    try {
      await act_m0(async () => root.render(createElement_m0(TooltipProvider_m0, null, createElement_m0(LogPanel_m0, {
        title: 'OnBase Emergency Contact', steps: [failure], timeline: [],
        headerActions: createElement_m0(FilingAttemptLinks, { history, runId: original }),
      }))));
      assert_m0.match(host.textContent ?? '', /OnBase session unavailable/);
      const attempts = host.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]');
      assert_m0(attempts);
      assert_m0.match(attempts.textContent || attempts.getAttribute('aria-label') || '', /OnBase attempt 1 · earlier/);
      await act_m0(async () => attempts.click());
      const currentLink = document.body.querySelector<HTMLAnchorElement>(`a[href*="run=${current}"]`);
      const earlierLink = document.body.querySelector<HTMLAnchorElement>(`a[href*="run=${original}"]`);
      assert_m0.match(currentLink?.getAttribute('href') ?? '', /day=2026-12-04.*section=logs/);
      assert_m0.equal(currentLink?.textContent, 'Current attempt 2');
      assert_m0.equal(earlierLink?.getAttribute('aria-current'), 'page');
    } finally { await act_m0(async () => root.unmount()); host.remove(); }
  });

  it_m0('offers only Stop OnBase filing on the current post-finish retry and keeps Pause and Stop on original and legacy filings', async () => {
    const { QUEUE, RUN_2 } = createDashboardModelFixtures();
    const pause = { key: 'pause', label: 'Pause run', intent: 'neutral', icon: 'pause', placement: ['menu'], kind: 'command', command: 'pause', expectedVersion: 1 };
    const row = QueueSurfaceWireSchema.parse({ ...QUEUE, actions: [...QUEUE.actions, pause], parent: queueParentFixture(RUN_2, {
      visibility: 'hidden-unless-failed', workflowId: 'emergency-contact-member', label: 'Emergency Contact member', filing: { rootWorkflowId: 'emergency-contact' } }) });
    const native = QueueSurfaceWireSchema.parse({ ...row, parent: queueParentFixture(RUN_2) });
    const current = { runId: row.runId, partitionDay: LocalDateSchema.parse('2026-12-04'), attempt: PositiveIntSchema.parse(2), version: row.rowRevision };
    const earlier = { runId: RunIdSchema.parse(RUN_2), partitionDay: LocalDateSchema.parse('2026-12-03'), attempt: PositiveIntSchema.parse(1), version: RowRevisionSchema.parse(4) };
    const history = { currentRunId: row.runId, stopAllowed: true, attempts: [earlier, current] };
    const host = document.createElement('div'); document.body.append(host);
    const root = createRoot_m0(host); const onAction = vi.fn<DashboardActionHandler>();
    const render = (selected: typeof row, filingAttempts?: RunDetailWire['filingAttempts'], controlsReady = true) => act_m0(async () => root.render(createElement_m0(TooltipProvider_m0, null,
      createElement_m0(MemberRunControls, { selection: { row: selected, workflowLabel: 'OnBase' }, onAction, filingAttempts, controlsReady }))));
    const labels = () => [...host.querySelectorAll('button')].map(button => button.getAttribute('aria-label'));
    try {
      await render(row, history);
      assert_m0.deepEqual(labels(), ['Stop OnBase filing']);
      await act_m0(async () => host.querySelector('button')?.click());
      assert_m0.deepEqual(onAction.mock.calls.map(([action, target]) => [action.kind === 'command' ? action.command : action.kind, target]), [['cancel', { runId: row.runId, expectedVersion: row.rowRevision }]]);
      await render(row, history, false);
      assert_m0.equal(host.querySelector('button')?.disabled, true);
      for (const stale of [{ ...history, stopAllowed: false }, { ...history, attempts: [earlier, { ...current, version: RowRevisionSchema.parse(row.rowRevision + 1) }] }]) {
        await render(row, stale);
        assert_m0.deepEqual(labels(), []);
      }
      await render({ ...row, status: 'failed' }, { ...history, currentRunId: earlier.runId, attempts: [current, { ...earlier, attempt: PositiveIntSchema.parse(3) }] });
      assert_m0.deepEqual(labels(), []);
      const legacyRetry = { currentRunId: row.runId, attempts: [earlier, current] };
      for (const ordinary of [{ currentRunId: row.runId, attempts: [current] }, legacyRetry]) {
        await render(row, ordinary);
        assert_m0.deepEqual(labels().map(label => label?.split(' ')[0]), ['Pause', 'Stop']);
      }
      await render(row);
      assert_m0.deepEqual(labels(), []);
      await render({ ...row, status: 'queued' }, legacyRetry);
      assert_m0.deepEqual(labels(), []);
      await render(native);
      assert_m0.deepEqual(labels().map(label => label?.split(' ')[0]), ['Pause', 'Stop']);
    } finally { await act_m0(async () => root.unmount()); host.remove(); }
  });

  it_m0('keeps the header on one line with a truncating title and the actions on the right', async () => {
    const host = document.createElement('div'); document.body.append(host);
    const root = createRoot_m0(host);
    try {
      await act_m0(async () => root.render(createElement_m0(TooltipProvider_m0, null, createElement_m0(LogPanel_m0, { title: 'A very long run title '.repeat(20), steps, timeline: [] }))));
      const row = host.querySelector('header > div'); assert_m0(row);
      assert_m0.doesNotMatch(row.className, /flex-wrap/);
      assert_m0.match(row.querySelector('h2')?.className ?? '', /\btruncate\b/);
      assert_m0.match(row.querySelector('h2 + span, h2 ~ span')?.className ?? '', /ml-auto/);
    } finally { await act_m0(async () => root.unmount()); host.remove(); }
  });

  it_m0('opens a served review from the header when no log step holds the decision', async () => {
    const host = document.createElement('div'); document.body.append(host);
    const root = createRoot_m0(host); const review = vi.fn();
    const plain: readonly LogStep_m0[] = [{ id: 'read', title: 'Read pages', time: '09:10:00', entries: [{ id: 'read-note', kind: 'note', time: '09:10:00', message: 'Pages read.' }] }];
    try {
      await act_m0(async () => root.render(createElement_m0(TooltipProvider_m0, null, createElement_m0(LogPanel_m0, { title: 'OCR', steps: plain, timeline: [], onReview: review }))));
      const button = [...host.querySelectorAll('button')].find(candidate => candidate.textContent === 'Review'); assert_m0(button);
      await act_m0(async () => button.click());
      assert_m0.equal(review.mock.calls.length, 1);
      await act_m0(async () => root.render(createElement_m0(TooltipProvider_m0, null, createElement_m0(LogPanel_m0, { title: 'OCR', steps: plain, timeline: [] }))));
      assert_m0.equal([...host.querySelectorAll('button')].filter(candidate => candidate.textContent === 'Review').length, 0);
    } finally { await act_m0(async () => root.unmount()); host.remove(); }
  });

  it_m0('finds the historical screenshot placeholder after the indexed capture command misses', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot_m0(host);
    const noteId = '33a627de-084a-4b79-a019-766fbc0051bf';
    const screenshotSteps: readonly LogStep_m0[] = [{ ...steps[0], entries: [{
      id: noteId, kind: 'note', time: '09:09:00', message: 'Screenshot unavailable.',
    }] }];
    const searchNotes = vi.fn(() => Promise.resolve({
      runId: RunIdSchema.parse('be50ab72-e0ca-4e76-8a58-43b30049a360'), indexedNoteIds: [noteId], matchedNoteIds: [],
    }));
    try {
      await act_m0(async () => root.render(createElement_m0(TooltipProvider_m0, null, createElement_m0(LogPanel_m0, {
        title: 'Jordan', steps: screenshotSteps, timeline: [], searchNotes,
      }))));
      const openSearch = host.querySelector<HTMLButtonElement>('button[aria-label="Search logs"]');
      assert_m0(openSearch);
      await act_m0(async () => openSearch.click());
      const input = host.querySelector<HTMLInputElement>('input[aria-label="Search logs"]');
      assert_m0(input);
      await typeInto(input, 'unavailable');
      assert_m0.equal(searchNotes.mock.calls.length, 1);
      assert_m0.match(host.querySelector('[role="search"]')?.textContent ?? '', /1 of 1/);
    } finally { await act_m0(async () => root.unmount()); host.remove(); }
  });

  it_m0('counts one Unicode match and keeps the next search available', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot_m0(host);
    const noteId = '33a627de-084a-4b79-a019-766fbc0051bf';
    const searchSteps: readonly LogStep_m0[] = [{ ...steps[0], entries: [
      { kind: 'note', id: 'visible-note', time: '09:09:00', message: 'İX' },
      { kind: 'note', id: noteId, time: '09:09:00', message: 'Extra', indexedMessage: true },
      ...steps[0].entries,
    ] }];
    const searchNotes = vi.fn(() => Promise.resolve({
      runId: RunIdSchema.parse('be50ab72-e0ca-4e76-8a58-43b30049a360'), indexedNoteIds: [noteId], matchedNoteIds: [],
    }));
    try {
      await act_m0(async () => root.render(createElement_m0(TooltipProvider_m0, null, createElement_m0(LogPanel_m0, {
        title: 'Jordan', steps: searchSteps, timeline: [], searchNotes,
      }))));
      const openSearch = host.querySelector<HTMLButtonElement>('button[aria-label="Search logs"]');
      assert_m0(openSearch);
      await act_m0(async () => openSearch.click());
      const input = host.querySelector<HTMLInputElement>('input[aria-label="Search logs"]');
      assert_m0(input);
      await typeInto(input, 'x');
      assert_m0.match(host.querySelector('[role="search"]')?.textContent ?? '', /1 of 1/);
      await typeInto(input, 'identity');
      assert_m0.match(host.querySelector('[role="search"]')?.textContent ?? '', /1 of 1/);
    } finally { await act_m0(async () => root.unmount()); host.remove(); }
  });

  it_m0.each([
    { fails: false, status: /1 of 1/ },
    { fails: true, status: /Search unavailable/ },
  ])('retains the settled search after adding trailing whitespace (fails: $fails)', async ({ fails, status }) => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot_m0(host);
    const noteId = '33a627de-084a-4b79-a019-766fbc0051bf';
    const searchSteps: readonly LogStep_m0[] = [{ ...steps[0], entries: [{
      id: noteId, kind: 'note', time: '09:09:00', message: 'Identity read finished.', indexedMessage: true,
    }, ...steps[0].entries] }];
    const searchNotes = vi.fn(() => fails ? Promise.reject(new Error('search failed')) : Promise.resolve({
      runId: RunIdSchema.parse('be50ab72-e0ca-4e76-8a58-43b30049a360'), indexedNoteIds: [noteId], matchedNoteIds: [],
    }));
    try {
      await act_m0(async () => root.render(createElement_m0(TooltipProvider_m0, null, createElement_m0(LogPanel_m0, {
        title: 'Jordan', steps: searchSteps, timeline: [], searchNotes,
      }))));
      const openSearch = host.querySelector<HTMLButtonElement>('button[aria-label="Search logs"]');
      assert_m0(openSearch);
      await act_m0(async () => openSearch.click());
      const input = host.querySelector<HTMLInputElement>('input[aria-label="Search logs"]');
      assert_m0(input);
      await typeInto(input, 'identity');
      assert_m0.match(host.querySelector('[role="search"]')?.textContent ?? '', status);
      await typeInto(input, 'identity ');
      assert_m0.equal(input.value, 'identity ');
      assert_m0.match(host.querySelector('[role="search"]')?.textContent ?? '', status);
      assert_m0.equal(searchNotes.mock.calls.length, 1);
    } finally { await act_m0(async () => root.unmount()); host.remove(); }
  });
});
}

{


const SOURCE = resolve_m1(import.meta.dirname, "../../../../src/dashboard/surfaces/run-detail/log-panel.tsx");

function code(): string {
  return readFileSync_m1(SOURCE, "utf8")
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/^[ \t]*\/\/.*$/gmu, "");
}

describe_m1("the detail region's breakpoints", () => {
  it_m1("keys on the COLUMN, never on the window", () => {
    const viewportQueries = [...code().matchAll(/(?<!@)\bmin-\[(\d+)px\]:(\S*)/gu)]
      .map((match) => `min-[${String(match[1])}px]:${String(match[2])}`);
    expect_m1(viewportQueries).toEqual([]);
  });
});
}
