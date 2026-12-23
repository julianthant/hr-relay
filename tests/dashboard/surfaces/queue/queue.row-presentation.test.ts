// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { it } from 'vitest';
import { rowPresentation } from '../../../../src/dashboard/surfaces/queue/queue-row-model.js';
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
const PARKED_NOTE = 'Open the run to check the write.';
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
const badge = (host: Element) => host.querySelector('[data-queue-labels] [data-slot="badge"]');

const MUTED = 'text-[color:var(--ds-fg-muted)]';
const RUNNING_FG = 'text-[color:var(--ds-status-running-fg)]';
const statusPill = (name: string, text: string) => `bg-[var(--ds-status-${name}-bg)] border-[color:var(--ds-status-${name}-border)] ${text}`;

const ROWS: readonly { name: string; row: Record<string, unknown>; label: string; chip: string; subline: string }[] = [
  { name: 'waiting', row: { status: 'awaiting-approval' }, label: 'Review', subline: 'text-ui-info',
    chip: 'bg-[var(--ds-queue-info-bg)] border-[color:var(--ds-queue-info-border)] text-ui-info' },
  { name: 'failed', row: { status: 'failed' }, label: 'Failed', subline: 'text-ui-danger',
    chip: 'bg-[var(--ds-queue-danger-bg)] border-[color:var(--ds-queue-danger-border)] text-ui-danger' },
  { name: 'parked', row: { status: 'blocked' }, label: 'Write parked', subline: 'text-[color:var(--ds-status-parked-fg)]',
    chip: statusPill('parked', 'text-[color:var(--ds-status-parked-fg)]') },
  { name: 'interrupted', row: { status: 'interrupted' }, label: 'Interrupted', subline: 'text-[color:var(--ds-status-parked-fg)]',
    chip: statusPill('parked', 'text-[color:var(--ds-status-parked-fg)]') },
  { name: 'running', row: { status: 'running' }, label: 'Running', subline: RUNNING_FG, chip: statusPill('running', 'text-ui-info') },
  { name: 'cancelling', row: { status: 'cancelling' }, label: 'Cancelling', subline: RUNNING_FG, chip: statusPill('running', RUNNING_FG) },
  { name: 'queued and paused', row: { status: 'queued', pauseControl: paused }, label: 'Paused', subline: MUTED,
    chip: 'bg-[var(--ds-status-cancelled-bg)] border-[color:var(--ds-status-queued-border)] text-[color:var(--ds-status-queued-fg)]' },
  { name: 'starting', row: { status: 'queued' }, label: 'Starting', subline: RUNNING_FG,
    chip: 'bg-[var(--ds-status-cancelled-bg)] border-[color:var(--ds-status-queued-border)] text-[color:var(--ds-status-queued-fg)]' },
  { name: 'verified done', row: { status: 'done' }, label: 'Done', subline: MUTED,
    chip: 'bg-[var(--ds-status-verified-done-solid-bg)] border-transparent text-[color:var(--ds-status-verified-done-solid-fg)]' },
  { name: 'done with warnings', row: { status: 'partial' }, label: 'Done', subline: MUTED,
    chip: statusPill('done-warnings', 'text-[color:var(--ds-fg-secondary)]') },
  { name: 'cancelled', row: { status: 'cancelled' }, label: 'Cancelled', subline: MUTED,
    chip: statusPill('cancelled', 'text-[color:var(--ds-status-cancelled-fg)]') },
];

const BADGES = ['waiting', 'failed', 'parked', 'interrupted', 'running', 'cancelling', 'queued', 'queued', 'verifiedDone', 'doneWarnings', 'cancelled'];

it('projects the lifecycle chip status and served subline', () => {
  assert.deepEqual(ROWS.map(({ row }) => rowPresentation(surfaceWith(row)).badge.status), BADGES);
  for (const expected of ROWS) {
    const view = rowPresentation(surfaceWith(expected.row));
    assert.deepEqual(view.subline, { text: live.value, tone: expected.subline }, expected.name);
  }
  assert.equal(rowPresentation(surfaceWith({ status: 'queued' })).badge.label, 'Starting');
  assert.equal(rowPresentation(surfaceWith({ status: 'queued', pauseControl: paused })).badge.label, undefined);
  assert.deepEqual(rowPresentation(surfaceWith({ status: 'queued', pauseControl: paused })).badge.pauseControl, paused);
  assert.equal(rowPresentation(surfaceWith({ status: 'running', liveMessage: absent })).subline.text, undefined);
});

it('renders the lifecycle chip labels and tones through the shared status badge', () => {
  for (const expected of ROWS) {
    const chip = badge(draw(surfaceWith(expected.row)));
    assert.equal(chip?.textContent, expected.label);
    assert.equal(tone(chip?.getAttribute('class') ?? undefined), classes(expected.chip));
  }
});

it('pins every pipeline step title and tone', () => {
  const steps = [
    ['done', 'bg-ui-info', { durationSec: 65, executions: 2 }, 'Step done 1m 05s ×2 (done)'],
    ['active', 'bg-ui-info ring-1 ring-ui-info ring-offset-1 ring-offset-[var(--ds-surface-1)]', { durationSec: 9 }, 'Step active 9s (active)'],
    ['pending', 'bg-[var(--ds-border)]', {}, 'Step pending (pending)'],
    ['failed', 'bg-[var(--ds-danger)]', {}, 'Step failed (failed)'],
    ['blocked', 'bg-[var(--ds-status-waiting-mark)]', {}, 'Step blocked (blocked)'],
    ['skipped', 'bg-[var(--ds-border-subtle)]', {}, 'Step skipped (skipped)'],
    ['cancelled', 'bg-[var(--ds-status-cancelled-mark)]', {}, 'Step cancelled (cancelled)'],
  ] as const;
  const pipeline = steps.map(([state, , measured]) => ({ id: `step-${state}`, label: `Step ${state}`, state, ...measured }));
  const view = rowPresentation(surfaceWith({ status: 'running', pauseControl: paused, pipeline }));
  assert.deepEqual(view.steps.map(step => step.title), steps.map(step => step[3]));
  assert.deepEqual(view.steps.map(step => tone(step.tone)), steps.map(step => classes(step[1])));
  assert.equal(view.steps.some(step => step.moving), false);
  assert.deepEqual(rowPresentation(surfaceWith({ status: 'running', pipeline })).steps.filter(step => step.moving)
    .map(step => step.id), ['step-active']);
});

const headerSurface = surfaceWith({ status: 'done', dryRun: true, resolvedInstances: [{ system: 'ucpath', instance: 'test' }],
  warnings: { state: 'present', count: 2, first: 'Check the record' } });

it('pins the header chip tones', () => {
  const view = rowPresentation(headerSurface);
  const quiet = 'border-[color:var(--ds-recess-border)] bg-[var(--ds-recess-bg)]';
  assert.equal(tone(view.chips.workflow), classes(`${quiet} text-[color:var(--ds-recess-fg-quiet)]`));
  assert.equal(tone(view.chips.test?.className), classes('border-[color:var(--ds-info-border)] bg-[var(--ds-info-bg)] text-[color:var(--ds-info-fg)]'));
  assert.equal(view.chips.warning?.title, 'Check the record');
  assert.equal(view.chips.warning?.count, 2);
  assert.equal(tone(view.chips.warning?.className),
    classes('border-[color:var(--ds-status-waiting-border)] bg-[var(--ds-status-waiting-bg)] text-[color:var(--ds-status-waiting-fg)]'));
});

it('renders the projected header chips on the row', () => {
  const host = draw(headerSurface);
  const chip = (text: string) => [...host.querySelectorAll('span')].find(node => node.textContent === text);
  const view = rowPresentation(headerSurface);
  assert.equal(chip('Person Lookup')?.className, view.chips.workflow);
  assert.equal(chip('Dry run')?.getAttribute('data-hover-label'), view.chips.rehearsal?.title);
  assert.ok(chip('Dry run')?.querySelector('svg') === null);
  assert.equal(chip('test')?.className, view.chips.test?.className);
  assert.equal(host.querySelector('[title="Check the record"]')?.className, view.chips.warning?.className);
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

it('withholds the parked note only while a withheld action is still served', () => {
  const note = (key?: string) => rowPresentation(surfaceWith({ status: 'blocked' }), { actions: key === undefined ? []
    : [{ key }] }).parkedNote;
  assert.equal(note(), PARKED_NOTE);
  for (const key of ['rerun', 'delete', 'cancel', 'cancel-tree']) assert.equal(note(key), undefined, key);
  for (const key of ['rename', 'bump', 'check-parked-write', 'recheck-write', 'fail-read-back', 'retry-failed-step']) assert.equal(note(key), PARKED_NOTE, key);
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
      state: { nowIso: '2026-08-03T20:00:00.000Z', openWells: new Set<string>() }, handlers: { onSelect() {} }, workflowLabelOf: () => 'Emergency Contact' }));
    assert(host.querySelectorAll('tr[data-demo-row-id]').length > 0, 'members render inline');
    const resumeButton = [...host.querySelectorAll('button')].some(button => button.getAttribute('aria-label') === 'Resume' || button.textContent === 'Resume');
    return { text: host.textContent ?? '', resumeButton };
  };
  const held = render(true);
  assert.ok(held.text.includes(RESUME_AWAITS_RETRIES));
  assert.equal(held.resumeButton, false);
  const restored = render(false);
  assert.ok(!restored.text.includes(RESUME_AWAITS_RETRIES));
  assert.equal(restored.resumeButton, true);
});

it('keeps the distinguishing end of long titles visible and the full title on hover', () => {
  const titles = ['Xerox Scan_10272026120410-ec-2pages-a.pdf', 'Xerox Scan_10272026120410-ec-2pages-b.pdf'];
  const drawn = titles.map(title => draw(surfaceWith({ status: 'queued', displayName: absent, title })));
  const tails = drawn.map(host => host.querySelector('[data-queue-title-tail]')?.textContent);
  assert.notEqual(tails[0], tails[1]);
  assert.ok(tails[0]?.endsWith('-a.pdf'));
  drawn.forEach((host, index) => assert.equal(host.querySelector('[data-demo-row-title]')?.getAttribute('title'), titles[index]));
  assert.ok(!draw(surfaceWith({ status: 'queued', displayName: absent, title: 'Short title' })).querySelector('[data-queue-title-tail]'));
});

it('shows an interrupted run as Interrupted in the Needs you band, apart from a parked write', () => {
  assert.equal(bandOf(rowPresentation(surfaceWith({ status: 'interrupted' })).badge.status), 'attention');
  assert.equal(bandOf(rowPresentation(surfaceWith({ status: 'blocked' })).badge.status), 'attention');
  assert.notEqual(badge(draw(surfaceWith({ status: 'interrupted' })))?.textContent, badge(draw(surfaceWith({ status: 'blocked' })))?.textContent);
  assert.equal(rowPresentation(surfaceWith({ status: 'interrupted' })).parkedNote, undefined);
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
