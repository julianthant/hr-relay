// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { it } from 'vitest';
import { linkedRunLinks, rowPresentation } from '../../../../src/dashboard/surfaces/queue/queue-row-model.js';
import { CANCELLED_TEXT, DUO_TEXT, RETRIES_TEXT, STATE_TEXT } from '../../../../src/dashboard/surfaces/queue/queue-row-text.js';
import { bandOf } from '../../../../src/dashboard/surfaces/queue/queue-bands-model.js';
import { groupQueueAttempts } from '../../../../src/dashboard/surfaces/queue/queue-items-model.js';
import type { QueueItemGroup } from '../../../../src/dashboard/surfaces/queue/queue-model.js';
import { QueueRow } from '../../../../src/dashboard/surfaces/queue/queue-row.js';
import { isTerminalQueueStatus, QueueSurfaceWireSchema, type QueueSurfaceWire } from '../../../../src/models/dashboard/projection.js';
import type { ActionDescriptorWire } from '../../../../src/models/dashboard/actions.js';
import { seedMockRuns } from '../../../support/fixtures/dashboard/workflow-mocks/workflow-mock-model.js';
import { mockQueueSurface } from '../../../support/fixtures/dashboard/workflow-mocks/workflow-queue-model.js';
import { FIXTURE_DAY_WIRE } from '../../../support/fixtures/dashboard/fixture-day.js';

const run = seedMockRuns().find(candidate => candidate.workflowId === 'person-lookup'); assert(run);
const base = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
const absent = { state: 'absent', reason: 'fixture' } as const;
const live = { state: 'present', value: 'Served live message' } as const;
const paused = { state: 'paused', expectedVersion: 1 } as const;
const RESUME_AWAITS_RETRIES = 'Retried members are still running. Resume when they finish.';

const surfaceWith = (overrides: Record<string, unknown>): QueueSurfaceWire => QueueSurfaceWireSchema.parse({
  ...base, dryRun: false, resolvedInstances: [], warnings: absent, liveMessage: live, pipeline: [], linkedRuns: [],
  ...(isTerminalQueueStatus(String(overrides.status)) ? {} : { endedAt: absent }), ...overrides,
});

function draw(surface: QueueSurfaceWire, actions: readonly ActionDescriptorWire[] = [], itemGroup?: QueueItemGroup): HTMLDivElement {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(createElement(QueueRow, { surface, actionsOf: () => actions,
    itemGroup, state: { nowIso: '2026-08-03T20:00:00.000Z', openWells: new Set<string>(), ...(itemGroup === undefined ? {} : { selectedRunId: surface.runId }) },
    handlers: { onSelect() {} }, workflowLabelOf: () => 'Person Lookup' }));
  return host;
}

const tone = (className: string | undefined): string => {
  assert(className);
  return className.split(' ').filter(name => /^(bg-|ring|border-\[color|border-transparent|text-ui-|text-\[color)/u.test(name)).sort().join(' ');
};
const classes = (list: string): string => list.split(' ').sort().join(' ');
const mark = (host: Element) => host.querySelector('[data-queue-mark]');

const statusFg = (name: string) => `text-[color:var(--ds-status-${name}-fg)]`;

const ROWS: readonly { name: string; row: Record<string, unknown>; label: string; tone: string; line: string }[] = [
  { name: 'waiting', row: { status: 'awaiting-approval', cardLine: 'Review the hire' }, label: 'Review', tone: 'text-[color:var(--ds-info-fg)]', line: 'Review the hire' },
  { name: 'failed', row: { status: 'failed', cardLine: 'Person not found' }, label: 'Failed', tone: statusFg('failed'), line: 'Person not found' },
  { name: 'parked', row: { status: 'blocked', cardLine: 'Confirm the save' }, label: 'Write parked', tone: statusFg('parked'), line: 'Confirm the save' },
  { name: 'interrupted', row: { status: 'interrupted' }, label: 'Interrupted', tone: statusFg('parked'), line: 'Interrupted' },
  { name: 'running', row: { status: 'running' }, label: 'Running', tone: statusFg('running'), line: live.value },
  { name: 'cancelling', row: { status: 'cancelling' }, label: 'Cancelling', tone: statusFg('running'), line: live.value },
  { name: 'queued and paused', row: { status: 'queued', pauseControl: paused }, label: 'Paused', tone: statusFg('queued'), line: `Paused · ${live.value}` },
  { name: 'starting', row: { status: 'queued' }, label: 'Starting', tone: statusFg('queued'), line: live.value },
  { name: 'verified done', row: { status: 'done' }, label: 'Done', tone: statusFg('verified-done'), line: '' },
  { name: 'done with warnings', row: { status: 'partial' }, label: 'Done with warnings', tone: statusFg('done-warnings'), line: '1 warning: Done with warnings' },
  { name: 'cancelled', row: { status: 'cancelled' }, label: 'Cancelled', tone: statusFg('cancelled'), line: 'Stopped by you' },
];

const BADGES = ['waiting', 'failed', 'parked', 'interrupted', 'running', 'cancelling', 'queued', 'queued', 'verifiedDone', 'doneWarnings', 'cancelled'];

it('projects the lifecycle mark status and second line', () => {
  assert.deepEqual(ROWS.map(({ row }) => rowPresentation(surfaceWith(row)).badge.status), BADGES);
  for (const expected of ROWS) {
    const view = rowPresentation(surfaceWith(expected.row));
    assert.equal(view.line, expected.line, expected.name);
  }
  assert.equal(rowPresentation(surfaceWith({ status: 'queued' })).badge.label, 'Starting');
  assert.equal(rowPresentation(surfaceWith({ status: 'queued', pauseControl: paused })).badge.label, undefined);
  assert.equal(rowPresentation(surfaceWith({ status: 'queued', pauseControl: paused })).badge.paused, true);
  assert.equal(rowPresentation(surfaceWith({ status: 'running', liveMessage: absent })).line, '');
  assert.equal(rowPresentation(surfaceWith({ status: 'interrupted', liveMessage: absent })).line, 'Interrupted');
});

it('renders the lifecycle labels and tones on the one state mark', () => {
  for (const expected of ROWS) {
    const drawn = mark(draw(surfaceWith(expected.row)));
    assert.equal(drawn?.textContent, expected.label);
    assert.equal(tone(drawn?.querySelector('svg')?.getAttribute('class') ?? undefined), classes(expected.tone));
  }
});

it('counts the current step of a working run and names it until a message says more', () => {
  const states = ['done', 'active', 'pending', 'failed', 'blocked', 'skipped', 'cancelled'] as const;
  const pipeline = states.map(state => ({ id: `step-${state}`, label: `Step ${state}`, state }));
  const working = surfaceWith({ status: 'running', pipeline });
  assert.equal(rowPresentation(working).line, live.value);
  assert.deepEqual(rowPresentation(working).steps, { count: '2 of 7', share: 1.5 / 7, current: 'Step active' });
  assert.equal(draw(surfaceWith({ status: 'running', pipeline, liveMessage: absent })).querySelector('[data-queue-line]')?.textContent, 'Person Lookup · Step active');
  assert.equal(rowPresentation(surfaceWith({ status: 'done', pipeline })).steps, undefined);
  assert.equal(rowPresentation(surfaceWith({ status: 'running', pauseControl: paused, pipeline })).line, `Paused · ${live.value}`);
});

it('reads Running on a card whose children are ready, without naming the step they finished', () => {
  const pipeline = [{ id: 'search', label: 'Search', state: 'done' }, { id: 'members', label: 'Members', state: 'active' }, { id: 'review', label: 'Review', state: 'pending' }];
  const drawn = (row: Record<string, unknown>) => {
    const host = draw(surfaceWith({ status: 'running', liveMessage: absent, pipeline, ...row }));
    return ['[data-queue-line]', '[data-queue-step-count]', '[data-queue-mark]'].map(part => host.querySelector(part)?.textContent);
  };
  assert.deepEqual(drawn({}), ['Person Lookup · Members', '2 of 3', 'Running']);
  assert.deepEqual(drawn({ childrenReady: true }), ['Person Lookup · Running', '2 of 3', 'Running']);
  assert.deepEqual(drawn({ childrenReady: true, liveMessage: live }), [`Person Lookup · ${live.value}`, '2 of 3', 'Running']);
  assert.deepEqual(rowPresentation(surfaceWith({ status: 'running', pipeline, childrenReady: true })).steps, { count: '2 of 3', share: 0.5, current: undefined });
  assert.equal(QueueSurfaceWireSchema.safeParse({ ...surfaceWith({ status: 'running', pipeline }), childrenReady: false }).success, false);
});

const headerSurface = surfaceWith({ status: 'done', dryRun: true, resolvedInstances: [{ system: 'ucpath', instance: 'test' }],
  warnings: { state: 'present', count: 2, first: 'Check the record' } });

it('keeps one tag at most and puts the warnings on the second line', () => {
  const view = rowPresentation(headerSurface);
  assert.equal(view.tag?.label, 'Dry run');
  assert.match(view.tag?.title ?? '', /^Dry run: nothing is written\. .+/u);
  assert.equal(view.line, '2 warnings: Check the record');
  assert.equal(rowPresentation(QueueSurfaceWireSchema.parse({ ...headerSurface, dryRun: false })).tag?.label, 'Test');
});

it('renders the projected tag and line on the row', () => {
  const host = draw(headerSurface);
  const tags = host.querySelectorAll('[data-queue-labels]');
  assert.equal(tags.length, 1);
  assert.equal(tags[0]?.textContent, 'Dry run');
  assert.equal(tags[0]?.classList.contains('uppercase'), true);
  const testTag = draw(surfaceWith({ ...headerSurface, dryRun: false })).querySelector('[data-queue-labels]');
  assert.equal(testTag?.textContent, 'Test');
  assert.equal(testTag?.classList.contains('uppercase'), false);
  assert.equal(tags[0]?.getAttribute('data-hover-label'), rowPresentation(headerSurface).tag?.title);
  assert.ok(tags[0]?.querySelector('svg') === null);
  assert.equal(host.querySelector('[data-queue-line]')?.textContent, 'Person Lookup · 2 warnings: Check the record');
  assert.equal(host.querySelector('[data-queue-line]')?.getAttribute('data-hover-label'), 'Person Lookup · 2 warnings: Check the record');
});

it('names the linked run each panel kind opens', () => {
  const kinds = ['run', 'review', 'group', 'member'];
  const { linkedRuns } = surfaceWith({ status: 'running', linkedRuns: kinds.map((panelKind, index) => ({
    runId: `00000000-0000-4000-8000-00000000142${index}`, partitionDay: '2026-08-03', workflowId: base.workflowId, label: panelKind, panelKind, status: 'running' })) });
  const names = linkedRunLinks(linkedRuns, undefined).map(link => link.name);
  assert.deepEqual(names, kinds.map(kind => `Open ${kind} run, running`));
});

it('keeps every text of a card to one short line without a full stop, and the whole text on hover', () => {
  const own = [...Object.values(STATE_TEXT), ...Object.values(CANCELLED_TEXT), DUO_TEXT, RETRIES_TEXT];
  for (const text of own) assert.match(text, /^[^.!?]{1,42}$/u, text);
  const whole = 'UCPath did not open the person page after three tries.';
  const failed = rowPresentation(surfaceWith({ status: 'failed', cardLine: 'Person page not opened', liveMessage: { state: 'present', value: whole } }));
  assert.deepEqual([failed.line, failed.full], ['Person page not opened', whole]);
  const warned = (first: string) => rowPresentation(surfaceWith({ status: 'partial', warnings: { state: 'present', count: 2, first } }));
  assert.equal(warned('Dates differ').line, '2 warnings: Dates differ');
  assert.deepEqual([warned('Dates differ. Check them.').line, warned('Dates differ. Check them.').full], ['2 warnings', '2 warnings: Dates differ. Check them.']);
  assert.deepEqual([warned('The dates were not checked in the CRM record.').line, warned('The dates were not checked in the CRM record.').full],
    ['2 warnings', '2 warnings: The dates were not checked in the CRM record.']);
});

it.each([
  ['operator', 'Stopped by you'], ['logout', 'Cancelled at log out'], ['stale-queue', 'Not started on its day'], ['sign-in-hold', 'Not started, sign-in failed'],
])('says who or what cancelled a run: %s', (cancelledBy, text) => {
  assert.equal(rowPresentation(surfaceWith({ status: 'cancelled', cancelledBy, liveMessage: absent })).line, text);
});

it.each([
  ['blocked', 'Confirm the save'], ['awaiting-approval', 'Review the hire'], ['failed', 'Open Logs for the cause'],
])('says for a %s run what the server says', (status, cardLine) => {
  const view = rowPresentation(surfaceWith({ status, cardLine, liveMessage: absent }));
  assert.deepEqual([view.line, view.full], [cardLine, cardLine]);
  assert.equal(rowPresentation(surfaceWith({ status, liveMessage: live })).line, '');
});

it('says what the server says for a cancelled run too, and keeps it under Cancelled', () => {
  const view = rowPresentation(surfaceWith({ status: 'cancelled', cancelledBy: 'operator', cardLine: 'Save unclear', liveMessage: absent }));
  assert.equal(view.line, 'Save unclear');
  assert.equal(bandOf(view.badge.status), 'cancelled');
});

it('always has a second line on a running card, and none on a queued or finished card without anything to say', () => {
  const drawnLine = (overrides: Record<string, unknown>) => draw(surfaceWith({ liveMessage: absent, ...overrides })).querySelector('[data-queue-line]')?.textContent;
  const step = (state: string) => ({ id: 'search', label: 'Search', state });
  assert.equal(drawnLine({ status: 'running', pipeline: [step('active')] }), 'Person Lookup · Search');
  assert.equal(drawnLine({ status: 'running', pipeline: [step('done'), { ...step('pending'), id: 'check' }] }), 'Person Lookup · Running');
  assert.equal(drawnLine({ status: 'running' }), 'Person Lookup · Running');
  for (const status of ['queued', 'done']) assert.equal(drawnLine({ status, outcome: undefined }), 'Person Lookup');
});

it.each([
  [{ status: 'done' }, 'Done in 10m 00s'],
  [{ status: 'failed' }, 'Failed after 10m 00s'],
  [{ status: 'running', endedAt: absent }, 'Running for 1h 00m'],
  [{ status: 'running', endedAt: absent, pauseControl: paused }, 'Paused, open for 1h 00m'],
  [{ status: 'queued', endedAt: absent, liveMessage: absent }, undefined],
])('gives the duration in the label of the state mark: %o', (overrides, expected) => {
  const label = mark(draw(surfaceWith({ startedAt: '2026-08-03T19:00:00.000Z', endedAt: { state: 'present', value: '2026-08-03T19:10:00.000Z' }, ...overrides })))?.getAttribute('data-hover-label') ?? '';
  if (expected === undefined) assert.doesNotMatch(label, /\d/u);
  else assert.equal(label, expected);
});

it('renders the wait reason on an operation with inline members while Resume is withheld, then restores Resume', () => {
  const source = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.surfaceKind === 'operation' && row.memberRunIds.length === 3);
  assert(source?.surfaceKind === 'operation');
  const members = FIXTURE_DAY_WIRE.queueSurfaces.filter(row => source.memberRunIds.includes(row.runId));
  const resume = { key: 'resume', kind: 'command', command: 'resume', expectedVersion: source.rowRevision, label: 'Resume', intent: 'neutral', icon: 'resume', placement: ['footer'] };
  const render = (held: boolean) => {
    const surface = QueueSurfaceWireSchema.parse({ ...source, status: 'queued', endedAt: absent,
      liveMessage: { state: 'present', value: held ? RESUME_AWAITS_RETRIES : 'Pause recorded. Resume to continue.' },
      pauseControl: held ? { state: 'paused', expectedVersion: source.rowRevision } : { state: 'paused', expectedVersion: source.rowRevision, command: 'resume' },
      actions: held ? [] : [resume] });
    const host = document.createElement('div');
    host.innerHTML = renderToStaticMarkup(createElement(QueueRow, { surface, members, actionsOf: candidate => candidate.actions,
      state: { nowIso: '2026-08-03T20:00:00.000Z', openWells: new Set([String(surface.runId)]) }, handlers: { onSelect() {} }, workflowLabelOf: () => 'Emergency Contact' }));
    assert(host.querySelectorAll('tr[data-demo-row-id]').length > 0, 'members render inline');
    const resumeButton = [...host.querySelectorAll('button')].some(button => button.getAttribute('aria-label') === 'Resume' || button.textContent === 'Resume');
    return { text: host.textContent ?? '', resumeButton };
  };
  const held = render(true);
  assert.ok(held.text.includes(RETRIES_TEXT));
  assert.equal(held.resumeButton, false);
  const restored = render(false);
  assert.ok(!restored.text.includes(RETRIES_TEXT));
  assert.equal(restored.resumeButton, true);
});

it('cuts a long title at its end and gives it in full on hover', () => {
  const title = 'Xerox Scan_10272026120410-ec-2pages-a.pdf';
  const drawn = draw(surfaceWith({ status: 'queued', displayName: absent, title })).querySelector('[data-demo-row-title]');
  assert.equal(drawn?.textContent, title);
  assert.equal(drawn?.childElementCount, 0);
  assert.ok(drawn?.classList.contains('truncate'));
  assert.equal(drawn?.getAttribute('data-hover-label'), title);
});

it('shows an interrupted run as Interrupted in the Failed band, apart from a parked write', () => {
  assert.equal(bandOf(rowPresentation(surfaceWith({ status: 'interrupted' })).badge.status), 'failed');
  assert.equal(bandOf(rowPresentation(surfaceWith({ status: 'blocked' })).badge.status), 'attention');
  assert.notEqual(mark(draw(surfaceWith({ status: 'interrupted' })))?.textContent, mark(draw(surfaceWith({ status: 'blocked' })))?.textContent);
  assert.equal(rowPresentation(surfaceWith({ status: 'interrupted', cardLine: undefined })).full, live.value);
});

it('badges a selected attempt with the status of the band the row sits in', () => {
  const attempt = surfaceWith({ status: 'failed' });
  const view = rowPresentation(attempt, { latest: { surface: surfaceWith({ status: 'queued' }) } });
  assert.equal(view.status, 'failed');
  assert.equal(view.badge.status, 'queued');
  assert.equal(bandOf(view.badge.status), 'queued');
});

it.each([
  'queued',
  'interrupted',
])('distinguishes an interrupted selection from the %s latest attempt', latest => {
  const earlier = surfaceWith({ status: 'interrupted', cardLine: 'The worker could not start', attempt: 7, startedAt: '2026-08-03T16:00:00.000Z' });
  const representative = surfaceWith({ status: latest, liveMessage: absent, attempt: 9, startedAt: '2026-08-03T16:10:00.000Z',
    runId: earlier.runId === FIXTURE_DAY_WIRE.queueSurfaces[0].runId ? FIXTURE_DAY_WIRE.queueSurfaces[1].runId : FIXTURE_DAY_WIRE.queueSurfaces[0].runId });
  const [item] = groupQueueAttempts([representative, earlier]);
  const host = draw(earlier, [], item);
  assert.equal(host.querySelector('[aria-label^="Attempts for "]')?.textContent, '#1');
  const group = host.querySelector('[role="group"]');
  const open = group?.querySelector('[data-queue-open]');
  const context = `Latest #2 ${latest} · Viewing #1 (interrupted)`;
  assert.equal(mark(host)?.getAttribute('data-queue-mark'), latest);
  assert.ok(group?.getAttribute('aria-label')?.endsWith(` · ${context}`));
  assert.equal(open?.getAttribute('aria-label'), group?.getAttribute('aria-label'));
  assert.equal(open?.getAttribute('aria-pressed'), 'true');
  assert.equal(group?.getAttribute('data-demo-row-id'), earlier.runId);
  assert.equal(group?.querySelector('[data-queue-line]')?.textContent?.includes(`${context} · The worker could not start`), true);
});

it('draws the focus ring of a card inside the edge that clips it', () => {
  const open = draw(surfaceWith({ status: 'running' })).querySelector('[data-queue-open]');
  assert(open);
  assert.equal(open.classList.contains('ds-focus'), true);
  assert.equal(open.classList.contains('[--ds-focus-ring-offset:-2px]'), true);
});
