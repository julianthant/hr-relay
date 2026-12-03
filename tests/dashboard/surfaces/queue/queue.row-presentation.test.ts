// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { it } from 'vitest';
import { QueueRow } from '../../../../src/dashboard/surfaces/queue/queue-row.js';
import { isTerminalQueueStatus, QueueSurfaceWireSchema, type QueueSurfaceWire } from '../../../../src/models/dashboard/projection.js';
import type { ActionDescriptorWire } from '../../../../src/models/dashboard/actions.js';
import { seedMockRuns } from '../../../support/fixtures/dashboard/workflow-mocks/workflow-mock-model.js';
import { mockQueueSurface } from '../../../support/fixtures/dashboard/workflow-mocks/workflow-queue-model.js';

const run = seedMockRuns().find(candidate => candidate.workflowId === 'person-lookup'); assert(run);
const base = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
const absent = { state: 'absent', reason: 'fixture' } as const;
const live = { state: 'present', value: 'Served live message' } as const;
const paused = { state: 'paused', expectedVersion: 1 } as const;
const PARKED_NOTE = 'Open the run to check the write.';

const surfaceWith = (overrides: Record<string, unknown>): QueueSurfaceWire => QueueSurfaceWireSchema.parse({
  ...base, dryRun: false, resolvedInstances: [], warnings: absent, liveMessage: live, pipeline: [], linkedRuns: [],
  // Only a settled run may carry an end instant.
  ...(isTerminalQueueStatus(String(overrides.status)) ? {} : { endedAt: absent }), ...overrides,
});

function draw(surface: QueueSurfaceWire, actions: readonly ActionDescriptorWire[] = []): HTMLDivElement {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(createElement(QueueRow, { surface, actionsOf: () => actions,
    state: { nowIso: '2026-08-03T20:00:00.000Z', openWells: new Set<string>() }, handlers: { onSelect() {} }, workflowLabelOf: () => 'Person Lookup' }));
  return host;
}

/** The colour classes only: layout classes may move, a tone may not. */
const tone = (node: Element | null | undefined): string => {
  assert(node);
  return [...node.classList].filter(name => /^(bg-|ring|border-\[color|border-transparent|text-ui-|text-\[color)/u.test(name)).sort().join(' ');
};
const classes = (list: string): string => list.split(' ').sort().join(' ');
const subline = (host: Element) => host.querySelector(`[title="${live.value}"]`)?.parentElement;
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
  { name: 'running', row: { status: 'running' }, label: 'Running', subline: RUNNING_FG, chip: statusPill('running', 'text-ui-info') },
  { name: 'cancelling', row: { status: 'cancelling' }, label: 'Cancelling', subline: RUNNING_FG, chip: statusPill('running', RUNNING_FG) },
  // A queued row with a live message reads as Starting unless it is paused.
  { name: 'queued and paused', row: { status: 'queued', pauseControl: paused }, label: 'Paused', subline: MUTED,
    chip: 'bg-transparent border-[color:var(--ds-status-queued-border)] text-[color:var(--ds-status-queued-fg)]' },
  { name: 'starting', row: { status: 'queued' }, label: 'Starting', subline: RUNNING_FG,
    chip: 'bg-transparent border-[color:var(--ds-status-queued-border)] text-[color:var(--ds-status-queued-fg)]' },
  { name: 'verified done', row: { status: 'done' }, label: 'Done', subline: MUTED,
    chip: 'bg-[var(--ds-status-verified-done-solid-bg)] border-transparent text-[color:var(--ds-status-verified-done-solid-fg)]' },
  { name: 'done with warnings', row: { status: 'partial' }, label: 'Done', subline: MUTED,
    chip: statusPill('done-warnings', 'text-[color:var(--ds-fg-secondary)]') },
  { name: 'cancelled', row: { status: 'cancelled' }, label: 'Cancelled', subline: MUTED,
    chip: statusPill('cancelled', 'text-[color:var(--ds-status-cancelled-fg)]') },
];

for (const expected of ROWS) {
  it(`pins the status chip and subline tone of a ${expected.name} row`, () => {
    const host = draw(surfaceWith(expected.row));
    assert.equal(badge(host)?.textContent, expected.label);
    assert.equal(tone(badge(host)), classes(expected.chip));
    assert.equal(tone(subline(host)), expected.subline);
  });
}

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
  // Paused holds the active segment still, so it carries only its table tone.
  const host = draw(surfaceWith({ status: 'running', pauseControl: paused,
    pipeline: steps.map(([state, , measured]) => ({ id: `step-${state}`, label: `Step ${state}`, state, ...measured })) }));
  const segments = [...host.querySelectorAll('[data-queue-progress] > span')];
  assert.deepEqual(segments.map(segment => segment.getAttribute('title')), steps.map(step => step[3]));
  assert.deepEqual(segments.map(tone), steps.map(step => classes(step[1])));
});

it('pins the four header chip tones', () => {
  const host = draw(surfaceWith({ status: 'done', dryRun: true, resolvedInstances: [{ system: 'ucpath', instance: 'test' }],
    warnings: { state: 'present', count: 2, first: 'Check the record' } }));
  const chip = (text: string) => [...host.querySelectorAll('span')].find(node => node.textContent === text);
  const quiet = 'border-[color:var(--ds-recess-border)] bg-[var(--ds-recess-bg)]';
  assert.equal(tone(chip('Person Lookup')), classes(`${quiet} text-[color:var(--ds-recess-fg-quiet)]`));
  assert.equal(tone(chip('dry run')), classes(`${quiet} text-[color:var(--ds-rehearsal-fg)]`));
  assert.equal(tone(chip('test')), classes('border-[color:var(--ds-info-border)] bg-[var(--ds-info-bg)] text-[color:var(--ds-info-fg)]'));
  assert.equal(tone(host.querySelector('[title="Check the record"]')),
    classes('border-[color:var(--ds-status-waiting-border)] bg-[var(--ds-status-waiting-bg)] text-[color:var(--ds-status-waiting-fg)]'));
});

it('pins the explanation of each linked panel kind', () => {
  const explanations = {
    run: 'Opening it shows the logs, recorded values, screenshots and operator decisions.',
    review: "Opening it shows the run's logs and review status.",
    group: 'Opening it lists the people it holds, attention first, and you can open any one of them from there.',
    member: 'Opening it walks the set — previous, next, and a checked mark so you keep your place in it.',
  };
  const host = draw(surfaceWith({ status: 'running', linkedRuns: Object.keys(explanations).map((panelKind, index) => ({
    runId: `00000000-0000-4000-8000-00000000142${index}`, partitionDay: '2026-08-03', workflowId: base.workflowId, label: panelKind, panelKind, status: 'running' })) }));
  assert.deepEqual([...host.querySelectorAll('[data-demo-row-link]')].map(link => link.getAttribute('title')),
    Object.entries(explanations).map(([kind, text]) => `${kind} — this run delegated to it and is waiting on it. ${text}`));
});

it('withholds the parked note only while a withheld action is still served', () => {
  const note = (key?: string) => draw(surfaceWith({ status: 'blocked' }), key === undefined ? []
    : [{ kind: 'navigation', key, label: key, intent: 'neutral', placement: ['menu'], navigate: { kind: 'self' } }])
    .querySelector('[data-queue-parked-note]')?.textContent;
  assert.equal(note(), PARKED_NOTE);
  for (const key of ['rerun', 'delete', 'cancel', 'cancel-tree']) assert.equal(note(key), undefined, key);
  for (const key of ['rename', 'bump', 'check-parked-write', 'recheck-write', 'fail-read-back', 'retry-failed-step']) assert.equal(note(key), PARKED_NOTE, key);
});
