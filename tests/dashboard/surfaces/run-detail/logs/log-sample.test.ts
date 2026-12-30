// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach,beforeEach,describe,it,vi } from 'vitest';
import { TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';
import { queueStoryRow } from "../../../../support/fixtures/dashboard/queue-row-story-surfaces.js";
import { MemberRunControls } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-member-controls.js";
import { LogSample } from '../../../../../src/dashboard/surfaces/run-detail/logs/log-sample.js';
import { exampleDecision } from '../../../../support/fixtures/dashboard/run-panel-story-fixtures.js';
import { initialMockDraft,type MockRun } from '../../../../support/fixtures/dashboard/workflow-mocks/workflow-mock-model.js';
import { mockQueueSurface } from '../../../../support/fixtures/dashboard/workflow-mocks/workflow-queue-model.js';
import { QueueSurfaceWireSchema } from "../../../../../src/models/dashboard/projection.js";
import { queueParentFixture } from "../../../../support/helpers/dashboard/queue-parent-fixture.js";
import { DryRunPreviewWireSchema } from '../../../../../src/models/dashboard/run-detail.js';

const { useRunWiring } = vi.hoisted(() => ({ useRunWiring: vi.fn() }));
vi.mock('../../../../../src/dashboard/state/client-context-model.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../../src/dashboard/state/client-context-model.js')>(),
  useDashboardClient: () => ({}), useDashboardCommandBinding: () => undefined,
}));
vi.mock('../../../../../src/dashboard/state/run-wiring-adapter.js', () => ({ useRunWiring }));
vi.mock('../../../../../src/dashboard/surfaces/run-detail/review/review.js', () => ({ RunReview: () => null }));

const sample = (props: ComponentProps<typeof LogSample>) => createElement(TooltipProvider, null, createElement(LogSample, props));

const NO_STEPS = { steps: [], timeline: [] };
const loadedWithoutSteps = (detail: object, logs: object = {}) => ({ state: 'loaded', snapshot: { detail, logs, unavailableEvidence: [] }, projection: NO_STEPS });

type PreviewState = 'available' | 'unavailable';

function previewOf(previewState: PreviewState) {
  if (previewState === 'unavailable') return DryRunPreviewWireSchema.parse({ state: 'unavailable', reason: 'preview-not-completed' });
  return DryRunPreviewWireSchema.parse({ state: 'available', coverage: 'full',
    stages: [{ id: 'submit', label: 'Submit', state: 'exercised', detail: 'Submit was not clicked.', submitNotClicked: true }] });
}

function assertFoundTransactions(container: HTMLElement): void {
  const table = container.querySelector('[aria-label="UCPath found transactions"]'); assert.ok(table);
  assert.equal(container.querySelectorAll('[aria-label="UCPath found transactions"]').length, 1);
  assert.match(table.textContent ?? '', /T123456/); assert.match(table.textContent ?? '', /11\/01\/26 1:02:03\.123456PM/);
  assert.match(table.textContent ?? '', /Could not verify the list/);
  const card = table.closest('form');
  assert.ok(card);
  assert.equal(card.getAttribute('aria-label'), 'Did the termination save in UCPath?');
  assert.equal(container.querySelectorAll('form').length, 1);
  assert.equal(table.querySelector<HTMLInputElement>('input[type="radio"]')?.disabled, true);
  assert.equal(card.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled, true);
  assert.equal(card.querySelector<HTMLButtonElement>('button[aria-label="Saved in UCPath Answer"]')?.disabled, false);
}

function assertPreviewPlacement({ container, markup, previewState }: { container: HTMLElement; markup: string; previewState: PreviewState }): void {
  assert.equal(container.querySelectorAll('[aria-label="Full dry-run preview"]').length, previewState === 'available' ? 1 : 0);
  if (previewState === 'available') assert.match(container.querySelector('[aria-label="Full dry-run preview"]')?.textContent ?? '', /Not clicked/);
  assert.doesNotMatch(markup, /Dry-run preview unavailable/);
  const tail = markup.indexOf('Additional retained step'); assert.ok(tail > 0);
  assert.ok(markup.indexOf('aria-label="UCPath found transactions"') < tail);
  if (previewState === 'available') assert.ok(markup.indexOf('aria-label="Full dry-run preview"') > tail);
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0));
  vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
  useRunWiring.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

describe('compact run headers', () => {
  it.each(['current', 'stale retry', 'stale link', 'no link', 'unknown write', 'held', 'child', 'different run'] as const)(
    'opens the served Rerun review from Retry step only for the current failed run (%s)', state => {
      const run: MockRun = { id: 'failed-lookup', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
      const link = { key: 'rerun', label: 'Rerun', kind: 'navigation', navigate: { kind: 'rerun', expectedVersion: state === 'stale link' ? 2 : 3 },
        intent: 'primary', icon: 'retry', placement: ['footer', 'menu'] };
      const row = QueueSurfaceWireSchema.parse({ ...mockQueueSurface(run, '2026-08-03T16:10:00.000Z'),
        parent: state === 'child' ? queueParentFixture('00000000-0000-4000-8000-000000000901') : null,
        status: 'failed', rowRevision: 3, actions: state === 'no link' ? [] : [link] });
      const send = { via: 'action', actionKey: 'retry-failed-step' };
      const served = { type: 'failed-retryable', title: 'A step failed', options: [{ id: 'retry', label: 'Retry step', hint: 'Nothing was written.', send }] };
      const failure = { failureId: 'failed', runId: state === 'different run' ? 'other' : row.runId, writeState: state === 'unknown write' ? 'unknown' : 'not-attempted',
        decision: served, retry: { key: send.actionKey, expectedVersion: state === 'stale retry' ? 2 : 3 } };
      const onAction = vi.fn(), onDecision = vi.fn();
      useRunWiring.mockReturnValue({ state: 'loaded', failure, onDecision: state === 'held' ? undefined : onDecision,
        snapshot: { detail: { header: { title: 'Lookup' }, availableSections: ['logs', 'failure'] }, logs: {}, unavailableEvidence: [] },
        projection: { timeline: [], steps: [{ id: 'failed', time: '09:00', title: 'Lookup', entries: [
          { kind: 'decision', id: 'failed', time: '09:00', decision: { title: 'Lookup', state: 'failed', served } }] }] } });
      const host = document.createElement('div');
      document.body.append(host);
      const root = createRoot(host);
      try {
        act(() => root.render(sample({ selection: { row, workflowLabel: 'Person lookup' }, onAction })));
        const retry = [...host.querySelectorAll('button')].find(button => button.textContent === 'Retry step');
        assert.ok(retry);
        assert.equal(retry.disabled, state !== 'current' && state !== 'child');
        act(() => retry.click());
        assert.deepEqual(onAction.mock.calls, state === 'current' ? [[link, { runId: row.runId, expectedVersion: 3 }]] : []);
        assert.equal(onDecision.mock.calls.length, state === 'child' ? 1 : 0);
      } finally {
        act(() => root.unmount());
        host.remove();
      }
    });
  it('keeps selected served logs on the served reader when a preview is requested', () => {
    useRunWiring.mockReturnValue({ state: 'failed', error: 'served logs unavailable' });
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const row = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
    const locationBefore = window.location.href;
    try {
      window.history.replaceState(null, '', '/?logPreview=selected');
      const markup = renderToStaticMarkup(sample({ selection: { row, workflowLabel: 'Person lookup' } }));
      assert.match(markup, />Could not load logs</);
      assert.doesNotMatch(markup, /served logs unavailable/);
      assert.equal(useRunWiring.mock.calls.length, 1);
    } finally { window.history.replaceState(null, '', locationBefore); }
  });
  it.each([
    ["oath-upload", "Oath Upload", "Reed.pdf"], ["oath-signature", "Oath Signature 2", "10000001"], ["ocr", "OCR", "Reed.pdf"],
  ])("keeps the %s subject out of the Logs heading", (workflowId, workflowLabel, title) => {
    useRunWiring.mockReturnValue({ state: "loading" });
    const run: MockRun = { id: "header-fixture", workflowId: "person-lookup", title, subject: title, draft: initialMockDraft("person-lookup"), approved: true, seeded: true };
    const row = QueueSurfaceWireSchema.parse({ ...mockQueueSurface(run, "2026-08-03T16:10:00.000Z"), workflowId, title, logTitle: workflowLabel });
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(sample({ selection: { row, workflowLabel } }));
    assert.equal(host.querySelector("h2")?.textContent, workflowLabel);
  });

  const upcoming = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `step-${index}`, label: `Step ${index}`, state: 'pending' }));
  const finished = { id: 'finished', label: 'Finished', state: 'done', durationSec: 0 };
  const duo = { state: 'present', kind: 'duo', system: 'ucpath', since: '2026-08-14T16:42:00.000Z' };
  it.each([
    ['a queued run that has not started', 'queued', { pipeline: upcoming(4) }, { steps: 4, lines: 0 }],
    ['a queued run with eight steps', 'queued', { pipeline: upcoming(8) }, { steps: 8, lines: 0 }],
    ['a queued run with a replayed step', 'queued', { pipeline: [{ id: 'replayed', label: 'Replayed', state: 'done' }, ...upcoming(3)] }, { steps: 4, lines: 0 }],
    ['a queued run with a timed step', 'queued', { pipeline: [finished, ...upcoming(3)] }, { steps: 4, lines: 4 }],
    ['a queued run waiting for Duo', 'queued', { pipeline: upcoming(4), operatorWait: duo }, { steps: 4, lines: 4 }],
    ['a running run with no recorded step', 'running', { pipeline: upcoming(4) }, { steps: 4, lines: 4 }],
    ['a run cancelled before its first step', 'cancelled', { pipeline: upcoming(4) }, { steps: 4, lines: 4 }],
    ['a run interrupted before its first step', 'interrupted', { pipeline: upcoming(4) }, { steps: 4, lines: 0 }],
    ['a completed run', 'done', { pipeline: [finished] }, { steps: 1, lines: 1 }],
  ] as const)('draws the loading timeline from the served steps of %s', (_name, status, overrides, expected) => {
    useRunWiring.mockReturnValue({ state: 'loading' });
    const host = document.createElement('div');
    host.innerHTML = renderToStaticMarkup(sample({ selection: { row: queueStoryRow(status, 1, overrides), workflowLabel: 'Person lookup' } }));
    const drawn = { steps: host.querySelectorAll('.log-strip > .log-cell').length, lines: host.querySelectorAll('.log-cell .log-meta').length };
    assert.deepEqual(drawn, expected);
  });

  it('shows a refusal that retrying cannot fix as one sentence with no Retry', () => {
    useRunWiring.mockReturnValue({ state: 'failed', retryable: false, error: "These logs don't match this run." });
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const row = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
    const markup = renderToStaticMarkup(sample({ selection: { row, workflowLabel: 'Person lookup' } }));
    assert.match(markup, /These logs don&#x27;t match this run\./);
    assert.doesNotMatch(markup, /Could not load logs/);
    assert.doesNotMatch(markup, /Retry/);
  });
  it('leaves a retryable streamed read to the server', () => {
    useRunWiring.mockReturnValue({ state: 'failed', retryable: true, error: 'served logs unavailable' });
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const row = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
    const markup = renderToStaticMarkup(sample({ selection: { row, workflowLabel: 'Person lookup' } }));
    assert.match(markup, />Could not load logs</);
    assert.doesNotMatch(markup, /Retry/);
  });

  it.each([true, false])('renders the served child retry in the header with current availability (%s)', available => {
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const row = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
    useRunWiring.mockReturnValue({ state: 'loaded', snapshot: { detail: { header: { title: 'Failed lookup' }, availableSections: ['logs'], childRetry: { label: 'Retry' } },
      logs: {}, unavailableEvidence: [] }, projection: NO_STEPS, ...(available ? { onChildRetry: vi.fn() } : {}) });
    const markup = renderToStaticMarkup(sample({ selection: { row, workflowLabel: 'Person lookup' } }));
    const header = markup.slice(markup.indexOf('<header'), markup.indexOf('</header>'));
    assert.match(header, /aria-label="Retry"/);
    const body = document.createElement('div');
    body.innerHTML = markup;
    const retry = body.querySelector<HTMLButtonElement>('[aria-label="Run actions"] button[aria-label="Retry"]');
    assert.ok(retry);
    assert.equal(retry.disabled, !available);
  });

  it.each([true, false])('clicks the served child Retry only when it is enabled (%s)', available => {
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const row = QueueSurfaceWireSchema.parse({ ...mockQueueSurface(run, '2026-08-03T16:10:00.000Z'),
      parent: queueParentFixture('00000000-0000-4000-8000-000000000901'),
      actions: [{ key: 'retry', label: 'Retry', kind: 'command', command: 'retry', expectedVersion: 1,
        intent: 'neutral', icon: 'retry', placement: ['banner'] }] });
    const onAction = vi.fn();
    const effects: string[] = [];
    const snapshot = { detail: { header: { title: 'Failed lookup' }, availableSections: ['logs'], childRetry: { label: 'Retry' } }, logs: {}, unavailableEvidence: [] };
    useRunWiring.mockReturnValue({ state: 'loaded', snapshot, projection: NO_STEPS, ...(available ? { onChildRetry: () => effects.push('retry') } : {}) });
    const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
    try {
      act(() => root.render(sample({ selection: { row, workflowLabel: 'Person lookup' }, onAction })));
      const button = host.querySelector<HTMLButtonElement>('button[aria-label="Retry"]'); assert.ok(button);
      assert.equal(host.querySelectorAll('button[aria-label="Retry"]').length, 1);
      act(() => button.click());
      assert.deepEqual(effects, available ? ['retry'] : []);
      useRunWiring.mockReturnValue({ state: 'loaded', snapshot, projection: NO_STEPS, onChildRetry: () => effects.push('updated') });
      act(() => root.render(sample({ selection: { row, workflowLabel: 'Person lookup' }, onAction })));
      const refreshed = host.querySelector<HTMLButtonElement>('button[aria-label="Retry"]'); assert.ok(refreshed);
      act(() => refreshed.click());
      assert.deepEqual(effects, available ? ['retry', 'updated'] : ['updated']);
      assert.equal(onAction.mock.calls.length, 0);
    } finally { act(() => root.unmount()); host.remove(); }
  });

  it('names the group a member opened from and goes back to it', () => {
    const run: MockRun = { id: 'member-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const parent = queueParentFixture('00000000-0000-4000-8000-000000000a01', { title: 'Spring onboarding' });
    const row = QueueSurfaceWireSchema.parse({ ...mockQueueSurface(run, '2026-08-03T16:10:00.000Z'), parent });
    const onOpenLinked = vi.fn<NonNullable<Parameters<typeof LogSample>[0]["onOpenLinked"]>>();
    useRunWiring.mockReturnValue(loadedWithoutSteps({ header: { title: 'Jordan' }, availableSections: ['logs'] }));
    const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
    try {
      act(() => root.render(sample({ selection: { row, workflowLabel: 'Person lookup' }, onOpenLinked })));
      const back = host.querySelector<HTMLButtonElement>('header button[aria-label="Back to Spring onboarding"]'); assert.ok(back);
      assert.equal(back.hasAttribute('title'), false);
      act(() => back.click());
      assert.deepEqual(onOpenLinked.mock.calls.map(call => call[0].runId), [parent.runId]);
    } finally { act(() => root.unmount()); host.remove(); }
  });

  it('shows the source page and revision when earlier review changes no longer apply', () => {
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const row = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
    useRunWiring.mockReturnValue(loadedWithoutSteps({ header: { title: 'OCR' }, availableSections: ['logs'], ocrReviewChanges: [{ sourcePage: 2, revision: 4 }] }));
    const markup = renderToStaticMarkup(sample({ selection: { row, workflowLabel: 'OCR' } }));
    assert.match(markup, /Earlier review changes no longer apply/);
    assert.match(markup, /Earlier review changes no longer apply/);
  });

  it('opens Review records as a dialog over the Logs panel and closes back to Logs', async () => {
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const row = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
    useRunWiring.mockReturnValue(loadedWithoutSteps({ header: { title: 'Native OCR' }, availableSections: ['logs', 'review'], ocrRecordCount: 2 }));
    const onReview = vi.fn(), onLogs = vi.fn();
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const sample = (open?: boolean) => createElement(TooltipProvider, null, createElement(LogSample, { selection: { row, workflowLabel: 'OCR' }, reviewOpen: open, onReview, onLogs }));
    const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
    const menu = () => host.querySelector<HTMLButtonElement>('button[aria-label="More actions"]');
    const records = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === 'Records (2)');
    try {
      act(() => root.render(sample()));
      assert.equal(document.querySelector('[role="dialog"]') === null, true);
      await act(async () => { menu()!.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
      await act(async () => { records()!.click(); }); assert.equal(onReview.mock.calls.length, 1);
      act(() => root.render(sample(true)));
      const dialog = document.querySelector('[role="dialog"]'); assert.ok(dialog);
      assert.match(dialog.textContent ?? '', /Review records/);
      assert.ok(menu(), 'the Logs panel stays behind the dialog');
      act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
      assert.equal(onLogs.mock.calls.length, 1);
    } finally { act(() => root.unmount()); host.remove(); }
  });

  it.each(['available', 'unavailable'] as const)('keeps UCPath findings and %s dry-run output at their own steps', previewState => {
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const row = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
    useRunWiring.mockReturnValue({ state: 'loaded', snapshot: { detail: { header: { title: 'Retained run' }, availableSections: ['logs'] },
      logs: { dryRunPreview: previewOf(previewState) }, unavailableEvidence: [] }, onDecision: vi.fn(),
      projection: { steps: [{ id: 'parked-submit', time: '13:02:03', title: 'Write parked',
      entries: [{ kind: 'decision', id: 'parked-submit', time: '13:02:03', decision: { ...exampleDecision('parked'), screenshots: undefined } }] },
      { id: 'retained-tail', time: '13:02:04', title: 'Additional retained step',
        entries: [{ kind: 'note', id: 'tail-note', time: '13:02:04', message: 'Retained' }] }], timeline: [],
      ucpathFindings: { stepId: 'parked-submit', presentation: { state: 'found', complete: true, authoritative: false,
        rows: [{ transactionNumber: 'T123456', person: 'Fixture, Jordan', employeeId: '10800000', transactionType: 'Terminatn',
          effectiveDate: '11/01/2026', submittedAt: '11/01/26 1:02:03.123456PM', detailVerified: true, match: 'exact' }] } } } });
    const markup = renderToStaticMarkup(sample({ selection: { row, workflowLabel: 'Person lookup' } }));
    const container = document.createElement('div'); container.innerHTML = markup;
    assertFoundTransactions(container);
    assertPreviewPlacement({ container, markup, previewState });
  });

  it('says inline why a completed dry run has no preview', () => {
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: { ...initialMockDraft('person-lookup'), dryRun: true }, approved: true, seeded: true };
    const row = { ...mockQueueSurface(run, '2026-08-03T16:10:00.000Z'), dryRun: true, status: 'done' as const };
    for (const [reason, text] of [['preview-result-unreadable', /The result could not be read/], ['preview-authority-unavailable', /Preview is unavailable/]] as const) {
      useRunWiring.mockReturnValue(loadedWithoutSteps({ header: { title: 'Dry run' }, availableSections: ['logs'] },
        { dryRunPreview: DryRunPreviewWireSchema.parse({ state: 'unavailable', reason }) }));
      const markup = renderToStaticMarkup(sample({ selection: { row, workflowLabel: 'Person lookup' } }));
      assert.match(markup, /Dry-run preview unavailable/);
      assert.match(markup, text);
      assert.doesNotMatch(markup, /No actions yet/);
    }
  });

  it('shows the full dry-run preview for a finished dry run whose logs hold no steps', () => {
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const row = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
    const dryRunPreview = DryRunPreviewWireSchema.parse({ state: 'available', coverage: 'full', stages: [{ id: 'submit', label: 'Submit', state: 'exercised', detail: 'Submit was not clicked.', submitNotClicked: true }] });
    useRunWiring.mockReturnValue(loadedWithoutSteps({ header: { title: 'Retained run' }, availableSections: ['logs'] }, { dryRunPreview }));
    const container = document.createElement('div');
    container.innerHTML = renderToStaticMarkup(sample({ selection: { row, workflowLabel: 'Person lookup' } }));
    assert.equal(container.querySelectorAll('[aria-label="Full dry-run preview"]').length, 1);
    assert.doesNotMatch(container.textContent, /No actions yet/);
  });

  it('lists a system completion as a Done row and keeps the count and Not clicked row', () => {
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const row = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
    const dryRunPreview = DryRunPreviewWireSchema.parse({ state: 'available', coverage: 'full', stages: [
      { id: 'ucpath-save', label: 'Save contacts', state: 'exercised', detail: 'Already in UCPath; the form was not staged.' },
      { id: 'onbase-import', label: 'File in OnBase', state: 'exercised', detail: 'Already filed in OnBase; the import was not staged.' },
      { id: 'submit', label: 'Submit', state: 'exercised', detail: 'Submit was not clicked.', submitNotClicked: true },
      { id: 'unused', label: 'Unused', state: 'skipped', detail: 'Another path was selected' },
      { id: 'manual', label: 'Manual', state: 'skipped', detail: 'Done outside Relay' },
      { id: 'later', label: 'Later', state: 'unavailable', detail: 'Needs a result from a live run' }] });
    useRunWiring.mockReturnValue(loadedWithoutSteps({ header: { title: 'Retained run' }, availableSections: ['logs'] }, { dryRunPreview }));
    const container = document.createElement('div');
    container.innerHTML = renderToStaticMarkup(sample({ selection: { row, workflowLabel: 'Person lookup' } }));
    const text = container.querySelector('[aria-label="Full dry-run preview"]')?.textContent ?? '';
    assert.match(text, /Already in UCPath; the form was not staged\.Done/);
    assert.match(text, /Already filed in OnBase; the import was not staged\.Done/);
    assert.match(text, /Not clicked/);
    assert.match(text, /3 exercised · 2 skipped · 1 unavailable/);
  });
});

it.each([["oath-signature", "Oath Signature 2", "10000001"], ["ocr", "OCR", "Reed.pdf"]])(
  "names running %s controls safely on hover and for assistive technology with and without a rename", async (workflowId, workflowLabel, title) => {
    vi.useFakeTimers();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      const base = queueStoryRow("running", 72);
      const pause = { key: "pause", kind: "command", command: "pause", expectedVersion: base.rowRevision,
        label: "Pause", intent: "neutral", icon: "pause", placement: ["footer"] };
      for (const displayName of [base.displayName, { state: "present", value: "Private rename" }]) {
        const row = queueStoryRow("running", 72, { workflowId, title, logTitle: workflowLabel, displayName,
          parent: queueParentFixture(queueStoryRow("running", 71).runId), actions: [pause, ...base.actions] });
        await act(async () => root.render(createElement(TooltipProvider, null, createElement(MemberRunControls, { selection: { row, workflowLabel } }))));
        for (const verb of ["Pause", "Stop"]) {
          const label = `${verb} ${workflowLabel}`;
          const button = host.querySelector(`button[aria-label="${label}"]`);
          assert.ok(button);
          const event = new MouseEvent("pointermove", { bubbles: true });
          Object.defineProperty(event, "pointerType", { value: "mouse" });
          await act(async () => { button.dispatchEvent(event); });
          await act(async () => { await vi.advanceTimersByTimeAsync(520); });
          assert.equal(document.querySelector('[role="tooltip"]')?.textContent, label);
          await act(async () => { button.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body })); });
          await act(async () => { await vi.advanceTimersByTimeAsync(520); });
        }
      }
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.useRealTimers();
    }
  });
