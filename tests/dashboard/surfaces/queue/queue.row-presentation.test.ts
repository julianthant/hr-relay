// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { it } from 'vitest';
import { rowPresentation } from '../../../../src/dashboard/surfaces/queue/queue-row-model.js';
import { CANCELLED_TEXT, DUO_TEXT, RETRIES_TEXT, STATE_TEXT } from '../../../../src/dashboard/surfaces/queue/queue-row-text.js';
import { bandOf } from '../../../../src/dashboard/surfaces/queue/queue-bands-model.js';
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

function draw(surface: QueueSurfaceWire, actions: readonly ActionDescriptorWire[] = []): HTMLDivElement {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(createElement(QueueRow, { surface, actionsOf: () => actions,
    state: { nowIso: '2026-08-03T20:00:00.000Z', openWells: new Set<string>() }, handlers: { onSelect() {} }, workflowLabelOf: () => 'Person Lookup' }));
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
  { name: 'waiting', row: { status: 'awaiting-approval' }, label: 'Review', tone: 'text-[color:var(--ds-info-fg)]', line: live.value },
  { name: 'failed', row: { status: 'failed' }, label: 'Failed', tone: statusFg('failed'), line: live.value },
  { name: 'parked', row: { status: 'blocked' }, label: 'Write parked', tone: statusFg('parked'), line: live.value },
  { name: 'interrupted', row: { status: 'interrupted' }, label: 'Interrupted', tone: statusFg('parked'), line: live.value },
  { name: 'running', row: { status: 'running' }, label: 'Running', tone: statusFg('running'), line: live.value },
  { name: 'cancelling', row: { status: 'cancelling' }, label: 'Cancelling', tone: statusFg('running'), line: live.value },
  { name: 'queued and paused', row: { status: 'queued', pauseControl: paused }, label: 'Paused', tone: statusFg('queued'), line: `Paused · ${live.value}` },
  { name: 'starting', row: { status: 'queued' }, label: 'Starting', tone: statusFg('queued'), line: live.value },
  { name: 'verified done', row: { status: 'done' }, label: 'Done', tone: statusFg('verified-done'), line: '' },
  { name: 'done with warnings', row: { status: 'partial' }, label: 'Done with warnings', tone: statusFg('done-warnings'), line: '1 warning: Done with warnings' },
  { name: 'cancelled', row: { status: 'cancelled' }, label: 'Cancelled', tone: statusFg('cancelled'), line: live.value },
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
  assert.equal(tags[0]?.getAttribute('data-hover-label'), rowPresentation(headerSurface).tag?.title);
  assert.ok(tags[0]?.querySelector('svg') === null);
  assert.equal(host.querySelector('[data-queue-line]')?.textContent, 'Person Lookup · 2 warnings: Check the record');
  assert.equal(host.querySelector('[data-queue-line]')?.getAttribute('data-hover-label'), 'Person Lookup · 2 warnings: Check the record');
});

it('names the delegated run each linked panel kind waits on', () => {
  const kinds = ['run', 'review', 'group', 'member'];
  const view = rowPresentation(surfaceWith({ status: 'running', linkedRuns: kinds.map((panelKind, index) => ({
    runId: `00000000-0000-4000-8000-00000000142${index}`, partitionDay: '2026-08-03', workflowId: base.workflowId, label: panelKind, panelKind, status: 'running' })) }));
  assert.deepEqual(view.linkedRuns.map(link => link.title),
    kinds.map(kind => `Waiting on ${kind}`));
});

it('says Waiting on only while the linked run is unfinished', () => {
  const view = rowPresentation(surfaceWith({ status: 'running', linkedRuns: [{
    runId: '00000000-0000-4000-8000-000000001430', partitionDay: '2026-08-03', workflowId: base.workflowId, label: 'OCR', panelKind: 'review', status: 'done' }] }));
  assert.deepEqual(view.linkedRuns.map(link => link.title), [undefined]);
});

it('keeps every text of a card to one short line without a full stop, and the whole text on hover', () => {
  const own = [...Object.values(STATE_TEXT), ...Object.values(CANCELLED_TEXT), DUO_TEXT, RETRIES_TEXT];
  for (const text of own) assert.match(text, /^[^.!?]{1,42}$/u, text);
  const line = (value: string) => {
    const { line: card, full } = rowPresentation(surfaceWith({ status: 'failed', liveMessage: { state: 'present', value } }));
    return [card, full];
  };
  assert.deepEqual(line('The page did not load.'), ['The page did not load', 'The page did not load.']);
  for (const long of ['The page did not load. Rerun the lookup.', 'UCPath did not open the person page after three tries.']) assert.deepEqual(line(long), ['Stopped on an error', long]);
  const warned = (first: string) => rowPresentation(surfaceWith({ status: 'partial', warnings: { state: 'present', count: 2, first } }));
  assert.equal(warned('Dates differ').line, '2 warnings: Dates differ');
  assert.deepEqual([warned('The dates were not checked in the CRM record.').line, warned('The dates were not checked in the CRM record.').full],
    ['2 warnings', '2 warnings: The dates were not checked in the CRM record.']);
});

it.each([
  ['operator', 'Stopped by you'], ['logout', 'Cancelled at log out'], ['stale-queue', 'Not started on its day'], ['sign-in-hold', 'Not started, sign-in failed'],
])('says who or what cancelled a run: %s', (cancelledBy, text) => {
  assert.equal(rowPresentation(surfaceWith({ status: 'cancelled', cancelledBy, liveMessage: absent })).line, text);
});

it('says that a save is not confirmed whatever actions are served', () => {
  assert.equal(rowPresentation(surfaceWith({ status: 'blocked', liveMessage: absent })).line, 'Save not confirmed');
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

it('keeps the distinguishing end of long titles visible and the full title on hover', () => {
  const titles = ['Xerox Scan_10272026120410-ec-2pages-a.pdf', 'Xerox Scan_10272026120410-ec-2pages-b.pdf'];
  const drawn = titles.map(title => draw(surfaceWith({ status: 'queued', displayName: absent, title })));
  const tails = drawn.map(host => host.querySelector('[data-queue-title-tail]')?.textContent);
  assert.notEqual(tails[0], tails[1]);
  assert.ok(tails[0]?.endsWith('-a.pdf'));
  drawn.forEach((host, index) => assert.equal(host.querySelector('[data-demo-row-title]')?.getAttribute('data-hover-label'), titles[index]));
  assert.ok(!draw(surfaceWith({ status: 'queued', displayName: absent, title: 'Short title' })).querySelector('[data-queue-title-tail]'));
});

it('shows an interrupted run as Interrupted in the Failed band, apart from a parked write', () => {
  assert.equal(bandOf(rowPresentation(surfaceWith({ status: 'interrupted' })).badge.status), 'failed');
  assert.equal(bandOf(rowPresentation(surfaceWith({ status: 'blocked' })).badge.status), 'attention');
  assert.notEqual(mark(draw(surfaceWith({ status: 'interrupted' })))?.textContent, mark(draw(surfaceWith({ status: 'blocked' })))?.textContent);
  assert.ok(!rowPresentation(surfaceWith({ status: 'interrupted', liveMessage: absent })).line.includes(STATE_TEXT.parked));
});

it('badges a selected attempt with the status of the band the row sits in', () => {
  const attempt = surfaceWith({ status: 'failed' });
  const view = rowPresentation(attempt, { bandStatus: 'queued' });
  assert.equal(view.badge.status, 'queued');
  assert.equal(bandOf(view.badge.status), 'queued');
});

it('draws the focus ring of a card inside the edge that clips it', () => {
  const open = draw(surfaceWith({ status: 'running' })).querySelector('[data-queue-open]');
  assert(open);
  assert.equal(open.classList.contains('ds-focus'), true);
  assert.equal(open.classList.contains('[--ds-focus-ring-offset:-2px]'), true);
});
