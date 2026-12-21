// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement, useState, type ComponentProps, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach,beforeEach,describe,it,vi } from 'vitest';
import { ToastProvider,TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';
import { PersonPreferencesContext } from '../../../../../src/dashboard/lib/person-preferences.js';
import type { InboxWiring } from '../../../../../src/dashboard/state/inbox-wiring-adapter.js';
import { useNotificationAlert,useNotificationRailModel } from '../../../../../src/dashboard/surfaces/notifications/notification-rail-model.js';
import type { NotificationItem } from '../../../../../src/dashboard/surfaces/notifications/notifications-view-model.js';
import { NEUTRAL_PERSON_PREFERENCES } from '../../../../../src/models/config/person-preferences.js';
import { LogSample } from '../../../../../src/dashboard/surfaces/run-detail/logs/log-sample.js';
import { LogPreview } from '../../../../support/fixtures/dashboard/log-preview/log-preview.js';
import { initialMockDraft,type MockRun } from '../../../../support/fixtures/dashboard/workflow-mocks/workflow-mock-model.js';
import { mockQueueSurface } from '../../../../support/fixtures/dashboard/workflow-mocks/workflow-queue-model.js';
import { QueueSurfaceWireSchema } from "../../../../../src/models/dashboard/projection.js";
import { queueParentFixture } from "../../../../support/helpers/dashboard/queue-parent-fixture.js";
import { buildWorkflowCatalog } from "../../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { launchWorkflows } from "../../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { FIXTURE_START_PICKER_BOOTSTRAP } from "../../../../support/helpers/dashboard/mock-world/fixture-start.js";
import { DryRunPreviewWireSchema } from '../../../../../src/models/dashboard/run-detail.js';

const { useRunWiring, projectRunLogs } = vi.hoisted(() => ({ useRunWiring: vi.fn(), projectRunLogs: vi.fn() }));
vi.mock('../../../../../src/dashboard/state/client-context-model.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../../src/dashboard/state/client-context-model.js')>(),
  useDashboardClient: () => ({}), useDashboardCommandBinding: () => undefined,
}));
vi.mock('../../../../../src/dashboard/state/run-wiring-adapter.js', () => ({ projectRunLogs, useRunWiring }));
vi.mock('../../../../../src/dashboard/surfaces/run-detail/review/review.js', () => ({ RunReview: () => null }));

type Arrival = Parameters<Parameters<InboxWiring['onPublication']>[0]>[0];
const sample = (props: ComponentProps<typeof LogSample>) => createElement(TooltipProvider, null, createElement(LogSample, props));
type PreviewState = 'none' | 'pending' | 'available' | 'unavailable';
function previewOf(previewState: PreviewState) {
  if (previewState === 'none') return undefined;
  if (previewState === 'available') {
    return DryRunPreviewWireSchema.parse({ state: 'available', coverage: 'full', stages: [{ id: 'submit', label: 'Submit', state: 'exercised', detail: 'Submit was not clicked.', submitNotClicked: true }] });
  }
  return DryRunPreviewWireSchema.parse(previewState === 'unavailable' ? { state: 'unavailable', reason: 'preview-not-completed' } : { state: 'pending' });
}
function assertFoundTransactions(container: HTMLElement): void {
  const table = container.querySelector('[aria-label="UCPath found transactions"]'); assert.ok(table);
  assert.equal(container.querySelectorAll('[aria-label="UCPath found transactions"]').length, 1);
  assert.match(table.textContent ?? '', /T123456/); assert.match(table.textContent ?? '', /11\/01\/26 1:02:03\.123456PM/);
  assert.match(table.textContent ?? '', /authority unverified/);
  for (const label of ['Submitted', 'Not submitted']) {
    const button: HTMLButtonElement | undefined = [...table.querySelectorAll('button')].find(candidate => candidate.textContent === label);
    assert.ok(button?.disabled);
  }
  const check = [...table.querySelectorAll('button')].find(candidate => candidate.textContent === 'Check again');
  assert.ok(check); assert.equal(check.disabled, false);
}
function assertPreviewPlacement({ container, markup, previewState, trailingStep }: { container: HTMLElement; markup: string; previewState: PreviewState; trailingStep: boolean }): void {
  assert.equal(container.querySelectorAll('[aria-label="Full dry-run preview"]').length, previewState === 'available' ? 1 : 0);
  if (previewState === 'available') assert.match(container.querySelector('[aria-label="Full dry-run preview"]')?.textContent ?? '', /Not clicked/);
  assert.doesNotMatch(markup, /Dry-run preview unavailable/);
  if (!trailingStep) return;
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
  projectRunLogs.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

describe('compact run headers', () => {
  it.each(['current', 'stale retry', 'stale link', 'no link', 'unknown write', 'held', 'child', 'different run', 'no catalog', 'wrong catalog'] as const)(
    'opens the served Rerun review from Retry step only for the current failed run (%s)', state => {
      const run: MockRun = { id: 'failed-lookup', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
      const link = { key: 'rerun', label: 'Rerun', kind: 'navigation', navigate: { kind: 'rerun', expectedVersion: state === 'stale link' ? 2 : 3 },
        intent: 'primary', icon: 'retry', placement: ['footer', 'menu'] };
      const row = QueueSurfaceWireSchema.parse({ ...mockQueueSurface(run, '2026-08-03T16:10:00.000Z'),
        parent: state === 'child' ? queueParentFixture('00000000-0000-4000-8000-000000000901') : null,
        status: 'failed', rowRevision: 3, actions: state === 'no link' ? [] : [link] });
      const send = { via: 'action', actionKey: 'retry-failed-step' };
      const served = { type: 'failed-retryable', title: 'A step failed', options: [{ id: 'retry', label: 'Retry step', hint: 'Nothing was written.', send }] };
      const failure = { failureId: 'failed', workflowId: row.workflowId, attempt: row.attempt, traceId: row.traceId, runId: state === 'different run' ? 'other' : row.runId, writeState: state === 'unknown write' ? 'unknown' : 'not-attempted',
        decision: served, retry: { kind: 'command', command: 'retry', key: send.actionKey, expectedVersion: state === 'stale retry' ? 2 : 3 } };
      const catalog = buildWorkflowCatalog(launchWorkflows(FIXTURE_START_PICKER_BOOTSTRAP.workflows));
      const workflow = catalog.find(entry => entry.id === (state === 'wrong catalog' ? 'emergency-contact' : row.workflowId));
      const onAction = vi.fn(), onDecision = vi.fn();
      useRunWiring.mockReturnValue({ state: 'loaded', failure, workflow: state === 'no catalog' ? undefined : workflow, onDecision: state === 'held' ? undefined : onDecision,
        snapshot: { detail: { runId: row.runId, rowRevision: row.rowRevision, header: { ...row, title: 'Lookup' }, availableSections: ['logs', 'failure'] }, logs: {}, unavailableEvidence: [] } });
      projectRunLogs.mockReturnValue({ timeline: [], steps: [{ id: 'failed', time: '09:00', title: 'Lookup', entries: [
        { kind: 'decision', id: 'failed', time: '09:00', decision: { title: 'Lookup', state: 'failed', served } }] }] });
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
  it('does not attach queue facts to an unrelated standalone log scenario', () => {
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const row = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
    const locationBefore = window.location.href;
    try {
      window.history.replaceState(null, '', '/?logPreview=separation');
      const unrelated = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(LogPreview, { selection: { row, workflowLabel: 'Person lookup' } })));
      assert.doesNotMatch(unrelated, /aria-label="Run context"/);
      window.history.replaceState(null, '', '/?logPreview=selected');
      const selected = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(LogPreview, { selection: { row, workflowLabel: 'Person lookup' } })));
      assert.doesNotMatch(selected, /aria-label="Run context"/); assert.match(selected, /aria-label="Selected run logs"/);
    } finally { window.history.replaceState(null, '', locationBefore); }
  });
  it('keeps selected served logs on the served reader when a preview is requested', () => {
    useRunWiring.mockReturnValue({ state: 'failed', error: 'served logs unavailable' });
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const row = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
    const locationBefore = window.location.href;
    try {
      window.history.replaceState(null, '', '/?logPreview=selected');
      const markup = renderToStaticMarkup(sample({ selection: { row, workflowLabel: 'Person lookup' } }));
      assert.match(markup, /Couldn&#x27;t load logs\./);
      assert.doesNotMatch(markup, /served logs unavailable/);
      assert.equal(useRunWiring.mock.calls.length, 1);
    } finally { window.history.replaceState(null, '', locationBefore); }
  });
  it('shows a refusal that retrying cannot fix as one sentence with no Retry', () => {
    useRunWiring.mockReturnValue({ state: 'failed', retryable: false, error: "These logs don't match this run." });
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const row = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
    const markup = renderToStaticMarkup(sample({ selection: { row, workflowLabel: 'Person lookup' } }));
    assert.match(markup, /These logs don&#x27;t match this run\./);
    assert.doesNotMatch(markup, /Couldn&#x27;t load logs/);
    assert.doesNotMatch(markup, /Retry/);
  });
  it('leaves a retryable streamed read to the server', () => {
    useRunWiring.mockReturnValue({ state: 'failed', retryable: true, error: 'served logs unavailable' });
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const row = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
    const markup = renderToStaticMarkup(sample({ selection: { row, workflowLabel: 'Person lookup' } }));
    assert.match(markup, /Couldn&#x27;t load logs\./);
    assert.doesNotMatch(markup, /Retry/);
  });

  it.each([true, false])('renders the served child retry in the log body with current availability (%s)', available => {
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const row = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
    useRunWiring.mockReturnValue({ state: 'loaded', snapshot: { detail: { header: { title: 'Failed lookup' }, availableSections: ['logs'], childRetry: { label: 'Retry' } },
      logs: {}, unavailableEvidence: [] }, ...(available ? { onChildRetry: vi.fn() } : {}) });
    projectRunLogs.mockReturnValue({ steps: [], timeline: [] });
    const markup = renderToStaticMarkup(sample({ selection: { row, workflowLabel: 'Person lookup' } }));
    const header = markup.slice(markup.indexOf('<header'), markup.indexOf('</header>'));
    assert.doesNotMatch(header, /aria-label="Retry"/);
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
    useRunWiring.mockReturnValue({ state: 'loaded', snapshot, ...(available ? { onChildRetry: () => effects.push('retry') } : {}) });
    projectRunLogs.mockReturnValue({ steps: [], timeline: [] });
    const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
    try {
      act(() => root.render(sample({ selection: { row, workflowLabel: 'Person lookup' }, onAction })));
      const button = host.querySelector<HTMLButtonElement>('button[aria-label="Retry"]'); assert.ok(button);
      assert.equal(host.querySelectorAll('button[aria-label="Retry"]').length, 1);
      act(() => button.click());
      assert.deepEqual(effects, available ? ['retry'] : []);
      useRunWiring.mockReturnValue({ state: 'loaded', snapshot, onChildRetry: () => effects.push('updated') });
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
    useRunWiring.mockReturnValue({ state: 'loaded', snapshot: { detail: { header: { title: 'Jordan' }, availableSections: ['logs'] }, logs: {}, unavailableEvidence: [] } });
    projectRunLogs.mockReturnValue({ steps: [], timeline: [] });
    const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
    try {
      act(() => root.render(sample({ selection: { row, workflowLabel: 'Person lookup' }, onOpenLinked })));
      const back = host.querySelector<HTMLButtonElement>('header button[aria-label="Back to Spring onboarding"]'); assert.ok(back);
      act(() => back.click());
      assert.deepEqual(onOpenLinked.mock.calls.map(call => call[0].runId), [parent.runId]);
    } finally { act(() => root.unmount()); host.remove(); }
  });

  it.each([true, false])('renders one root batch Retry in its own log body and uses its separate callback (%s)', available => {
    const run: MockRun = { id: 'batch-header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const row = QueueSurfaceWireSchema.parse({ ...mockQueueSurface(run, '2026-08-03T16:10:00.000Z'), status: 'failed', parent: null,
      session: { state: 'present', itemScope: 'session', sessionId: '00000000-0000-4000-8000-000000000902', origin: { kind: 'start-plan', startPlanId: '00000000-0000-4000-8000-000000000903', actorId: 'local-operator' },
        presentation: { layout: 'batch', groupInQueue: true, version: 1, startedAt: '2026-08-03T16:10:00.000Z' } },
      actions: [{ key: 'retry-batch-member', label: 'Retry', kind: 'command', command: 'retry', expectedVersion: 1, intent: 'neutral', icon: 'retry', placement: ['banner'] }] });
    const onAction = vi.fn(), onBatchMemberRetry = vi.fn();
    useRunWiring.mockReturnValue({ state: 'loaded', snapshot: { detail: { header: { title: 'Failed batch person' }, availableSections: ['logs'] },
      logs: {}, unavailableEvidence: [] }, ...(available ? { onBatchMemberRetry } : {}) });
    projectRunLogs.mockReturnValue({ steps: [], timeline: [] });
    const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
    try {
      act(() => root.render(sample({ selection: { row, workflowLabel: 'Person lookup' }, onAction })));
      const buttons = host.querySelectorAll<HTMLButtonElement>('button[aria-label="Retry"]'); assert.equal(buttons.length, 1);
      assert.ok(buttons[0].closest('header') === null);
      assert.equal(buttons[0].disabled, !available); act(() => buttons[0].click());
      assert.equal(onBatchMemberRetry.mock.calls.length, Number(available)); assert.equal(onAction.mock.calls.length, 0);
    } finally { act(() => root.unmount()); host.remove(); }
  });

  it('shows the served name in the logs header and keeps it on a fresh render', () => {
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const row = QueueSurfaceWireSchema.parse({ ...mockQueueSurface(run, '2026-08-03T16:10:00.000Z'), title: 'Jordan',
      displayName: { state: 'present', value: 'April contacts' } });
    const snapshot = { detail: { header: { title: 'April contacts' }, availableSections: ['logs'] }, logs: {}, unavailableEvidence: [] };
    useRunWiring.mockReturnValue({ state: 'loaded', snapshot });
    projectRunLogs.mockReturnValue({ steps: [], timeline: [] });
    const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
    const draw = () => sample({ selection: { row, workflowLabel: 'Person lookup' } });
    try {
      act(() => root.render(draw()));
      assert.equal(host.querySelector('h2')?.textContent, 'April contacts');
      act(() => root.unmount());
      const reloaded = createRoot(host);
      act(() => reloaded.render(draw()));
      assert.equal(host.querySelector('h2')?.textContent, 'April contacts');
      useRunWiring.mockReturnValue({ state: 'loading' });
      act(() => reloaded.render(draw()));
      assert.equal(host.querySelector('h2')?.textContent, 'April contacts');
      act(() => reloaded.unmount());
    } finally { host.remove(); }
  });

  it('shows the source page and revision when earlier review changes no longer apply', () => {
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const row = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
    useRunWiring.mockReturnValue({ state: 'loaded', snapshot: { detail: { header: { title: 'OCR' }, availableSections: ['logs'], ocrReviewChanges: [{ sourcePage: 2, revision: 4 }] },
      logs: {}, unavailableEvidence: [] } });
    projectRunLogs.mockReturnValue({ steps: [], timeline: [] });
    const markup = renderToStaticMarkup(sample({ selection: { row, workflowLabel: 'OCR' } }));
    assert.match(markup, /Earlier review changes no longer apply/);
    assert.match(markup, /Review the new values/);
  });

  it('opens Review records as a dialog over the Logs panel and closes back to Logs', async () => {
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const row = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
    useRunWiring.mockReturnValue({ state: 'loaded', snapshot: { detail: { header: { title: 'Native OCR' }, availableSections: ['logs', 'review'], ocrRecordCount: 2 }, logs: {}, unavailableEvidence: [] } });
    projectRunLogs.mockReturnValue({ steps: [], timeline: [] });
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

  it.each([
    { previewState: 'none', trailingStep: false },
    { previewState: 'pending', trailingStep: false },
    { previewState: 'available', trailingStep: false },
    { previewState: 'unavailable', trailingStep: false },
    { previewState: 'available', trailingStep: true },
    { previewState: 'unavailable', trailingStep: true },
  ] as const)('keeps UCPath findings and $previewState dry-run output at their own steps (trailing: $trailingStep)', ({ previewState, trailingStep }) => {
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const row = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
    const dryRunPreview = previewOf(previewState);
    useRunWiring.mockReturnValue({ state: 'loaded', snapshot: { detail: { header: { title: 'Retained run' }, availableSections: ['logs'] },
      logs: { ...(dryRunPreview === undefined ? {} : { dryRunPreview }) }, unavailableEvidence: [] }, onUcpathDecision: vi.fn() });
    projectRunLogs.mockReturnValue({ steps: [{ id: 'parked-submit', time: '13:02:03', title: 'Write parked',
      entries: [{ kind: 'note', id: 'parked-note', time: '13:02:03', message: 'Uncertain' }] },
      ...(trailingStep ? [{ id: 'retained-tail', time: '13:02:04', title: 'Additional retained step',
        entries: [{ kind: 'note', id: 'tail-note', time: '13:02:04', message: 'Retained' }] }] : [])], timeline: [],
      ucpathFindings: { stepId: 'parked-submit', attemptLabel: 'Attempt 1', presentation: { state: 'found', complete: true, authoritative: false,
        rows: [{ transactionNumber: 'T123456', person: 'Fixture, Jordan', employeeId: '10800000', transactionType: 'Terminatn',
          effectiveDate: '11/01/2026', submittedAt: '11/01/26 1:02:03.123456PM', detailVerified: true, match: 'exact' }] } } });
    const markup = renderToStaticMarkup(sample({ selection: { row, workflowLabel: 'Person lookup' } }));
    const container = document.createElement('div'); container.innerHTML = markup;
    assertFoundTransactions(container);
    assertPreviewPlacement({ container, markup, previewState, trailingStep });
  });
  for (const status of ['failed', 'cancelled'] as const) it(`keeps the toast count when a ${status} dry run is closed and reopened`, async () => {
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: { ...initialMockDraft('person-lookup'), dryRun: true }, approved: true, seeded: true };
    const row = { ...mockQueueSurface(run, '2026-08-03T16:10:00.000Z'), dryRun: true, status };
    const dryRunPreview = DryRunPreviewWireSchema.parse({ state: 'unavailable', reason: 'preview-not-completed' });
    useRunWiring.mockReturnValue({ state: 'loaded', snapshot: { detail: { header: { title: 'Dry run' }, availableSections: ['logs'] }, logs: { dryRunPreview }, unavailableEvidence: [] } });
    projectRunLogs.mockReturnValue({ steps: [], timeline: [] });
    const listeners = new Set<(arrival: Arrival) => void>();
    const inbox: InboxWiring = { state: { state: 'ready', items: [], pinned: [] }, notice: '', control: async () => true, canAct: () => true, canClear: () => true, readAll: async () => undefined, clear: async () => true, clearAll: async () => undefined, open: () => undefined,
      onPublication: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; } };
    const emissions: string[] = [];
    const session: { setOpen: (open: boolean) => void } = { setOpen: () => undefined };
    function Session() {
      const [open, setOpen] = useState(true); session.setOpen = setOpen;
      const deliver = useNotificationAlert(() => undefined);
      useNotificationRailModel({ setOpen: () => undefined, onOpenNotification: () => undefined, served: inbox,
        onAlert: (item, sound) => { emissions.push(item.id); deliver(item, sound); } });
      return open ? sample({ selection: { row, workflowLabel: 'Person lookup' } }) : null;
    }
    const host = document.createElement('div'); document.body.append(host);
    const root = createRoot(host);
    const preferences = { value: NEUTRAL_PERSON_PREFERENCES, state: 'ready' as const };
    const wrap = (children: ReactNode) => createElement(PersonPreferencesContext.Provider, { value: { snapshot: () => preferences, subscribe: () => () => undefined, change: async () => true } },
      createElement(ToastProvider, null, children));
    await act(async () => root.render(wrap(createElement(Session))));
    const failure: NotificationItem = { id: 'failed', title: 'Run failed notice', tone: 'danger', subject: 'Jordan', workflow: 'Person Lookup', detail: 'Review the failed run.', age: 'Just now', read: false, action: 'Open log', kind: 'run', destination: { kind: 'refused', reason: 'target-unavailable' } };
    await act(async () => { if (status === 'failed') for (const listener of listeners) listener({ sourceId: 'failed', item: failure }); });
    const toastCount = () => document.querySelectorAll('[data-slot="toast"]:not([data-ending-style])').length;
    const delivered = (document.body.textContent ?? '').match(/Run failed notice/g)?.length ?? 0;
    assert.equal(delivered, status === 'failed' ? 1 : 0);
    assert.equal(toastCount(), delivered);
    assert.deepEqual(emissions, status === 'failed' ? ['failed'] : []);
    for (let open = 0; open < 2; open += 1) {
      await act(async () => session.setOpen(false));
      assert.equal([...host.querySelectorAll('h2')].filter(heading => heading.textContent === 'Dry run').length, 0);
      assert.equal(toastCount(), delivered);
      await act(async () => session.setOpen(true));
      assert.equal([...host.querySelectorAll('h2')].filter(heading => heading.textContent === 'Dry run').length, 1);
      assert.deepEqual(emissions, status === 'failed' ? ['failed'] : [], 'reopening the run emits nothing new');
      assert.equal((document.body.textContent ?? '').match(/Run failed notice/g)?.length ?? 0, delivered);
      assert.equal(toastCount(), delivered);
      assert.doesNotMatch(document.body.textContent ?? '', /preview unavailable|did not complete/i);
    }
    await act(async () => root.unmount()); host.remove();
  });

  it('says inline why a completed dry run has no preview', () => {
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: { ...initialMockDraft('person-lookup'), dryRun: true }, approved: true, seeded: true };
    const row = { ...mockQueueSurface(run, '2026-08-03T16:10:00.000Z'), dryRun: true, status: 'done' as const };
    projectRunLogs.mockReturnValue({ steps: [], timeline: [] });
    for (const [reason, text] of [['preview-result-unreadable', /The result could not be read/], ['preview-authority-unavailable', /Preview is unavailable/]] as const) {
      useRunWiring.mockReturnValue({ state: 'loaded', snapshot: { detail: { header: { title: 'Dry run' }, availableSections: ['logs'] }, logs: { dryRunPreview: DryRunPreviewWireSchema.parse({ state: 'unavailable', reason }) }, unavailableEvidence: [] } });
      const markup = renderToStaticMarkup(sample({ selection: { row, workflowLabel: 'Person lookup' } }));
      assert.match(markup, /Dry-run preview unavailable/); assert.match(markup, text);
    }
  });

  it('shows the full dry-run preview for a finished dry run whose logs hold no steps', () => {
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const row = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
    const dryRunPreview = DryRunPreviewWireSchema.parse({ state: 'available', coverage: 'full', stages: [{ id: 'submit', label: 'Submit', state: 'exercised', detail: 'Submit was not clicked.', submitNotClicked: true }] });
    useRunWiring.mockReturnValue({ state: 'loaded', snapshot: { detail: { header: { title: 'Retained run' }, availableSections: ['logs'] }, logs: { dryRunPreview }, unavailableEvidence: [] } });
    projectRunLogs.mockReturnValue({ steps: [], timeline: [] });
    const container = document.createElement('div');
    container.innerHTML = renderToStaticMarkup(sample({ selection: { row, workflowLabel: 'Person lookup' } }));
    assert.equal(container.querySelectorAll('[aria-label="Full dry-run preview"]').length, 1);
  });

  it('lists a system completion as a Done row and keeps the count and Not clicked row', () => {
    const run: MockRun = { id: 'header-fixture', workflowId: 'person-lookup', title: 'Jordan', subject: 'Jordan', draft: initialMockDraft('person-lookup'), approved: true, seeded: true };
    const row = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
    const dryRunPreview = DryRunPreviewWireSchema.parse({ state: 'available', coverage: 'full', stages: [
      { id: 'ucpath-save', label: 'Save contacts', state: 'exercised', detail: 'Already in UCPath; the form was not staged.' },
      { id: 'onbase-import', label: 'File in OnBase', state: 'exercised', detail: 'Already filed in OnBase; the import was not staged.' },
      { id: 'submit', label: 'Submit', state: 'exercised', detail: 'Submit was not clicked.', submitNotClicked: true }] });
    useRunWiring.mockReturnValue({ state: 'loaded', snapshot: { detail: { header: { title: 'Retained run' }, availableSections: ['logs'] }, logs: { dryRunPreview }, unavailableEvidence: [] } });
    projectRunLogs.mockReturnValue({ steps: [], timeline: [] });
    const container = document.createElement('div');
    container.innerHTML = renderToStaticMarkup(sample({ selection: { row, workflowLabel: 'Person lookup' } }));
    const text = container.querySelector('[aria-label="Full dry-run preview"]')?.textContent ?? '';
    assert.match(text, /Already in UCPath; the form was not staged\.Done/);
    assert.match(text, /Already filed in OnBase; the import was not staged\.Done/);
    assert.match(text, /Not clicked/);
    assert.match(text, /3 of 3 steps exercised/);
  });
});
