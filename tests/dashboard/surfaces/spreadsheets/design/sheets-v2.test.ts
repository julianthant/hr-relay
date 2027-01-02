// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, it, vi } from 'vitest';
import { WorkbookLibraryEntrySchema } from '../../../../../src/models/dashboard/workbook-library.js';
import { ToastProvider, TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';

const wiring = vi.hoisted(() => {
  const authority = {};
  return { catalogLoading: false, adapter: { readAuthority: () => authority } };
});
const entry = WorkbookLibraryEntrySchema.parse({ libraryId: 'roster', version: 1, name: 'Roster.xlsx', updatedAt: '2026-11-01T00:00:00Z', rowCount: 1,
  worksheets: [{ id: 'people', name: 'People' }], metadata: { typeId: 'roster-type', sharePoint: null },
  type: { id: 'roster-type', name: 'Roster', keyFieldId: 'email', fields: ['email'], defaultWorkbookId: 'roster' },
  state: { libraryId: 'roster', revision: 1, removed: false, pinned: false, tags: [], origin: { kind: 'local' } } });
const RUN_ID = '11111111-1111-4111-8111-111111111111';
const runOutput = WorkbookLibraryEntrySchema.parse({ ...entry, libraryId: 'run-output', name: 'Separations.xlsx',
  state: { ...entry.state, libraryId: 'run-output', origin: { kind: 'workflow', workflowLabel: 'Separations', workflowId: 'separations',
    runId: RUN_ID, partitionDay: '2026-11-01', rowCount: 1, rowSubject: 'person' } } });
vi.mock('../../../../../src/dashboard/state/spreadsheet-wiring-adapter.js', () => ({
  useSpreadsheetWiringAdapter: () => ({ adapter: wiring.adapter, catalog: wiring.catalogLoading ? [] : [entry, runOutput], compatibility: undefined, catalogLoading: wiring.catalogLoading,
    catalogError: undefined, openError: undefined, draft: undefined, pendingLibraries: [] }),
}));
const { SheetsV2 } = await import('../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js');

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
let root: Root | undefined;
let host: HTMLElement;
beforeEach(() => { vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }); host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; host.remove(); vi.unstubAllGlobals(); });
const render = (props: Parameters<typeof SheetsV2>[0] = {}) => act(async () =>
  root?.render(createElement(ToastProvider, null, createElement(TooltipProvider, null, createElement(SheetsV2, props)))));

it('shows a busy region and no guessed rows while the spreadsheet list loads', async () => {
  wiring.catalogLoading = true;
  await render();
  const loading = host.querySelector('[role="status"][aria-busy="true"][aria-label="Loading spreadsheets"]');
  assert.ok(loading, 'a labelled loading region');
  assert.equal(host.querySelector('li[data-sheet]') === null, true, 'no guessed rows');
  assert.doesNotMatch(host.textContent ?? '', /Loading spreadsheets…/u);
});

it('shows a skeleton while an opened spreadsheet loads', async () => {
  wiring.catalogLoading = false;
  await render();
  const row = host.querySelector<HTMLElement>('li[aria-label="Roster.xlsx"]'); assert.ok(row);
  await act(async () => row.click());
  assert.ok(host.querySelector('[role="status"][aria-busy="true"][aria-label="Opening Roster.xlsx"]'), 'a labelled loading region');
  assert.ok([...host.querySelectorAll('button')].some(node => node.textContent?.trim() === 'Spreadsheets'));
  assert.doesNotMatch(host.textContent ?? '', /Opening…/u);
});

it('opens the run that made a spreadsheet from its name and names the control Open run', async () => {
  wiring.catalogLoading = false;
  const onOpenRun = vi.fn();
  await render({ onOpenRun });
  const names = [...host.querySelectorAll('li[data-sheet] button[aria-label^="Open run"]')].map(node => node.getAttribute('aria-label'));
  assert.deepEqual(names, ['Open run for Separations.xlsx']);
  const link = host.querySelector<HTMLButtonElement>('button[aria-label="Open run for Separations.xlsx"]');
  assert.ok(link);
  assert.equal(link.textContent, 'Separations.xlsx');
  await act(async () => link.click());
  assert.deepEqual(onOpenRun.mock.calls, [[RUN_ID, '2026-11-01']]);
  assert.ok(host.querySelector('li[aria-label="Separations.xlsx"]'), 'the list stays open');
});
