// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { it } from 'vitest';
import { createRoot } from 'react-dom/client';
import { QueuePanel } from '../../../../src/dashboard/surfaces/queue/queue.js';
import { QueueRow } from '../../../../src/dashboard/surfaces/queue/queue-row.js';
import { StatusBadge } from '../../../../src/dashboard/surfaces/shared/status/status.js';
import { seedMockRuns } from '../../../support/fixtures/dashboard/workflow-mocks/workflow-mock-model.js';
import { mockQueueSurface } from '../../../support/fixtures/dashboard/workflow-mocks/workflow-queue-model.js';
import { QueueSurfaceWireSchema } from '../../../../src/models/dashboard/projection.js';
import { DS_STATUS, DS_STATUS_ORDER } from '../../../../src/dashboard/ds/primitives/status-model.js';
it('renders all eight mounted seed Search and Match outcomes in completed Queue rows', () => {
  const runs = seedMockRuns().filter(run => run.workflowId === 'person-lookup');
  assert.equal(runs.length, 8);
  assert.equal(new Set(runs.map(run => run.id)).size, 8);
  assert.deepEqual(runs.map(run => [run.draft.lookupMode, run.businessOutcome?.label]), [
    ['search', 'Active'], ['search', 'Inactive'], ['search', 'CRM only'], ['search', 'Multiple matches'], ['search', 'Not found'], ['search', 'Undetermined'], ['match', 'Found'], ['match', 'Not found in UCPath'],
  ]);
  for (const run of runs) {
    const surface = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
    const html = renderToStaticMarkup(createElement(QueueRow, { outcome: run.businessOutcome, surface, state: { nowIso: '2026-08-03T20:00:00.000Z', openWells: new Set<string>() }, handlers: { onSelect() {} }, workflowLabelOf: () => 'Person Lookup' }));
    const host = document.createElement('div'); host.innerHTML = html;
    assert.equal(surface.status, 'done'); assert(host.textContent?.includes(run.businessOutcome!.label));
  }
});
it('preserves every other lifecycle badge even when supplied a business outcome', () => {
  for (const status of DS_STATUS_ORDER) {
    const html = renderToStaticMarkup(createElement(StatusBadge, { status, presentation: 'queue', outcome: { label: 'CRM only', tone: 'warning' } }));
    const host = document.createElement('div'); host.innerHTML = html;
    assert.equal(host.textContent, status === 'verifiedDone' || status === 'doneWarnings' ? 'CRM only' : DS_STATUS[status].label);
  }
});

it('describes the lifecycle done count as done without claiming receipt verification', async () => {
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
  const run = seedMockRuns().find(run => run.workflowId === 'person-lookup'); assert(run);
  const surface = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
  assert.equal(surface.status, 'done');
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  const selected: string[] = [];
  try {
    await act(async () => root.render(createElement(QueuePanel, { surfaces: [surface], state: { nowIso: '2026-08-03T20:00:00.000Z', openWells: new Set<string>() },
      handlers: { onSelect(id) { selected.push(id); } }, workflowLabelOf: () => 'Person Lookup', panel: { panelLabel: 'Person Lookup' } })));
    assert.match(host.querySelector('[data-queue-band="finished"]')?.textContent ?? '', /^Done\s*1$/u);
    assert.doesNotMatch(host.textContent ?? '', /1 verified/u);
    assert.equal(host.querySelectorAll('[data-demo-row-id]').length, 1);
    await act(async () => host.querySelector<HTMLElement>('[data-demo-row-id]')?.click());
    assert.deepEqual(selected, [surface.runId]);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it('updates an outcome-only QueuePanel change and preserves partial warning facts', async () => {
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
  const parent = seedMockRuns().find(run => run.workflowId === 'person-lookup'); assert(parent);
  const surface = QueueSurfaceWireSchema.parse({ ...mockQueueSurface(parent, '2026-08-03T16:10:00.000Z'), status: 'partial', warnings: { state: 'present', count: 3, first: 'Three observations need review' } });
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  const props = { surfaces: [surface], state: { nowIso: '2026-08-03T20:00:00.000Z', openWells: new Set<string>() }, handlers: { onSelect() {} }, workflowLabelOf: () => 'Person Lookup', panel: { panelLabel: 'Person Lookup'} };
  try {
    await act(async () => root.render(createElement(QueuePanel, { ...props, outcomes: new Map([[String(surface.runId), { label: 'Active', tone: 'success' as const }]]) })));
    assert(host.textContent?.includes('Active'));
    await act(async () => root.render(createElement(QueuePanel, { ...props, outcomes: new Map([[String(surface.runId), { label: 'Undetermined', tone: 'warning' as const }]]) })));
    assert(host.textContent?.includes('Undetermined')); assert(!host.textContent?.includes('Active'));
    assert.equal(host.querySelector('[data-queue-line]')?.textContent, 'Person Lookup · Undetermined · 3 warnings: Three observations need review');
    assert(host.querySelector('[data-queue-mark="doneWarnings"] svg')?.getAttribute('class')?.includes('--ds-status-done-warnings-fg'));
  } finally { await act(async () => root.unmount()); host.remove(); }
});
it('says one thing on an empty day: a title and a Start run button, with no finished-today box', async () => {
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  let started = 0;
  try {
    await act(async () => root.render(createElement(QueuePanel, { surfaces: [], state: { nowIso: '2026-08-03T20:00:00.000Z', openWells: new Set<string>() },
      handlers: { onSelect() {} }, workflowLabelOf: () => 'Person Lookup', panel: { panelLabel: 'Person Lookup', onStartRun: () => { started += 1; } } })));
    assert.match(host.textContent ?? '', /No runs on this day/u);
    assert.doesNotMatch(host.textContent ?? '', /simply nothing|Today:/u);
    await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === 'Start run')?.click());
    assert.equal(started, 1);
  } finally { await act(async () => root.unmount()); host.remove(); }
});
it('names a past day plainly and totals finished runs only without a filter', () => {
  const run = seedMockRuns().find(run => run.workflowId === 'person-lookup'); assert(run);
  const surface = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
  const draw = (listing?: { filter: { kind: 'status'; word: string } }) => {
    const host = document.createElement('div');
    host.innerHTML = renderToStaticMarkup(createElement(QueuePanel, { surfaces: [surface], state: { nowIso: '2026-08-04T20:00:00.000Z', openWells: new Set<string>() },
      handlers: { onSelect() {} }, workflowLabelOf: () => 'Person Lookup', listing, panel: { panelLabel: 'Person Lookup' } }));
    return host;
  };
  const all = draw();
  assert.match(all.querySelector('[data-queue-band="finished"]')?.textContent ?? '', /^Done\s*1$/u);
  assert.equal(all.querySelectorAll('[data-queue-digest]').length, 0);
  const filtered = draw({ filter: { kind: 'status', word: 'done' } });
  assert.equal(filtered.querySelectorAll('[data-queue-band="finished"]').length, 1);
  assert.equal(filtered.querySelectorAll('[data-queue-digest]').length, 0);
});
it('omits the member table and member count on a plain run card', () => {
  const run = seedMockRuns().find(run => run.workflowId === 'person-lookup'); assert(run);
  const surface = mockQueueSurface(run, '2026-08-03T16:10:00.000Z');
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(createElement(QueueRow, { surface, state: { nowIso: '2026-08-03T20:00:00.000Z', openWells: new Set<string>() }, handlers: { onSelect() {} }, workflowLabelOf: () => 'Person Lookup' }));
  assert.equal(host.querySelectorAll('table').length, 0);
  const body = host.querySelector('[data-queue-body]');
  assert(body);
  assert.equal(body.querySelectorAll('[data-queue-member-count]').length, 0);
});

it("shows a failed start without offering a run to open", () => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(createElement(QueuePanel, {
    surfaces: [], state: { nowIso: "2026-08-03T20:00:00.000Z", openWells: new Set<string>() },
    handlers: { onSelect: assert.fail }, workflowLabelOf: () => "Person Lookup", panel: { panelLabel: "Person Lookup" },
    listing: { failedStarts: [{ commandId: "test-start", workflowId: "person-lookup", people: ["Sky Example", "Lake Example"] }] },
  }));
  assert.ok(host.querySelector('[data-queue-band="failed"]'));
  assert.ok(host.querySelector('[data-queue-mark="failed"]'));
  assert.match(host.textContent, /Sky Example, Lake Example/u);
  assert.match(host.querySelector("[data-queue-body]")?.textContent ?? "", /Person Lookup/u);
  assert.doesNotMatch(host.textContent, /No runs on this day/u);
  assert.ok(host.querySelector("[data-queue-open]") === null);
});
