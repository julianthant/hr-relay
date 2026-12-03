// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, it, vi } from 'vitest';
import { WorkbookLibraryEntrySchema } from '../../../../../src/models/dashboard/workbook-library.js';
import type { EditableWorkbook } from '../../../../../src/rules/spreadsheets/workbook-io.js';
import { ToastProvider, TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';

const wiring = vi.hoisted(() => ({ adapter: {} as Record<string, ReturnType<typeof vi.fn>>, catalog: [] as unknown[], loading: false, error: undefined as string | undefined, pending: [] as string[], draft: undefined as { document: EditableWorkbook } | undefined,
  compatibility: undefined as unknown, read: (): Promise<EditableWorkbook> => new Promise<never>(() => {}) }));
const LINK = 'https://relay-audit-fixture-six-1.sharepoint.com/sites/hr/roster.xlsx';
const version = (id: string, n: number) => ({ id, name: `v${n}`, snapshotId: id, version: n, savedAt: `2026-11-0${n}T00:00:00Z`, source: 'operator' });
const make = (libraryId: string, name: string, options: { pinned?: boolean; linked?: boolean } = {}) => WorkbookLibraryEntrySchema.parse({ libraryId, version: 2, name, updatedAt: '2026-11-02T00:00:00Z', rowCount: 1,
  worksheets: [{ id: 'people', name: 'People' }], metadata: { typeId: 't', sharePoint: options.linked ? { url: LINK, verifiedAt: '2026-11-01T00:00:00Z' } : null },
  type: { id: 't', name: 'Roster', keyFieldId: 'email', fields: ['email'], defaultWorkbookId: 'roster' },
  state: { libraryId, revision: 1, selectedVersionId: 'v2', removed: false, origin: { kind: 'local' }, pinned: options.pinned ?? false, tags: [], versions: [version('v1', 1), version('v2', 2)] } });
vi.mock('../../../../../src/dashboard/state/spreadsheet-wiring-adapter.js', () => ({
  useSpreadsheetWiringAdapter: () => ({ adapter: wiring.adapter, catalog: wiring.catalog, compatibility: wiring.compatibility, catalogLoading: wiring.loading,
    catalogError: wiring.error, openError: undefined, draft: wiring.draft, pendingLibraries: wiring.pending }),
}));
vi.mock('../../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-import-client.js', () => ({ importSpreadsheetInWorker: () => wiring.read() }));
const { SheetsV2 } = await import('../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js');

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
let root: Root | undefined;
let host: HTMLElement;
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  wiring.adapter = { changeLibrary: vi.fn(async () => ({ state: 'refused', message: 'No.' })), refreshCatalog: vi.fn(async () => undefined), snapshot: vi.fn(() => ({ pendingLibraries: [] })) };
  wiring.catalog = [make('roster', 'Roster.xlsx', { pinned: true, linked: true })];
  wiring.loading = false; wiring.error = undefined; wiring.pending = []; wiring.draft = undefined;
  wiring.compatibility = undefined; wiring.read = () => new Promise<never>(() => {});
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; host.remove(); document.body.innerHTML = ''; vi.unstubAllGlobals(); });
const render = () => act(async () => root?.render(createElement(ToastProvider, null, createElement(TooltipProvider, null, createElement(SheetsV2)))));
const click = (element: Element | null | undefined) => { assert.ok(element); return act(async () => { (element as HTMLElement).click(); }); };

it('draws nothing while the list is first read: a busy region, no guessed search bar, table or rows', async () => {
  wiring.loading = true; await render();
  const frame = host.querySelector('[role="status"][aria-busy="true"][aria-label="Loading spreadsheets"]');
  assert.ok(frame);
  assert.equal(frame.childElementCount, 0);
  assert.equal(host.querySelector('[data-slot="skeleton"], .ds-table-toolbar, .sv2-card, .sv2-row') === null, true);
});

it('shows an opening sheet\'s heading at once and a loading frame only where its grid will be', async () => {
  await render();
  await click(host.querySelector('li[aria-label="Roster.xlsx"]'));
  const frame = host.querySelector('[role="status"][aria-busy="true"][aria-label="Opening Roster.xlsx"]');
  assert.ok(frame);
  const heading = [...host.querySelectorAll('h1')].find(node => node.textContent === 'Roster.xlsx');
  assert.ok(heading, 'the name is already known from the list');
  assert.equal(frame.contains(heading), false);
  assert.ok(host.querySelector('button[aria-label="Versions, now v2"]'), 'the heading actions are the opened sheet\'s');
  assert.ok(frame.querySelector('.ds-toolbar-row [data-slot="skeleton"]'), 'the search keeps its place');
  assert.ok(frame.querySelector('.sv2-card [data-slot="skeleton"]'));
});

it('keeps the opened sheet\'s heading mounted, focus included, when its workbook arrives', async () => {
  await render();
  await click(host.querySelector('li[aria-label="Roster.xlsx"]'));
  const versions = host.querySelector<HTMLButtonElement>('button[aria-label="Versions, now v2"]');
  assert.ok(versions);
  versions.focus();
  wiring.draft = { document: { name: 'Roster.xlsx', themes: [], hasFormulas: false, sheets: [{ id: 'people', name: 'People', width: 2, hidden: [], headerRow: 1,
    columnBindings: [{ id: 'email', sourceColumn: 0, sourceHeader: 'Email', fieldId: 'email', basis: 'manual' }],
    rows: [{ id: 'header', cells: [{ value: 'Email' }, { value: 'Name' }] }, { id: 'sample', cells: [{ value: 'avery@example.test' }, { value: 'Example, Avery' }] }] }] } };
  await render();
  assert.equal(host.querySelector('[aria-label="Opening Roster.xlsx"]') === null, true);
  assert.ok(host.querySelector('section[aria-label="Preview"]'), 'the grid replaced the loading frame');
  assert.equal(host.querySelector('button[aria-label="Versions, now v2"]') === versions, true, 'the same heading node');
  assert.equal(document.activeElement === versions, true);
});

const pick = async (name: string) => {
  const input = host.querySelector<HTMLInputElement>('input[type="file"]');
  assert.ok(input);
  Object.defineProperty(input, 'files', { configurable: true, value: [{ name, size: 9_000, arrayBuffer: async () => new ArrayBuffer(1) }] });
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
};
const button = (text: string) => [...document.body.querySelectorAll('button')].find(node => node.textContent?.trim() === text);

it('opens a picked file as a draft page whose grid waits for the read, with Add to library off until then', async () => {
  await render();
  await pick('Large roster.csv');
  assert.equal(host.querySelector<HTMLInputElement>('input[aria-label="Name"]')?.value, 'Large roster');
  assert.match(host.textContent ?? '', /Not in the library yet/u);
  assert.ok(host.querySelector('[role="status"][aria-busy="true"][aria-label="Opening Large roster"]'));
  assert.equal(button('Add to library')?.disabled, true);
  await click(button('Discard'));
  assert.ok(host.querySelector('li[aria-label="Roster.xlsx"]'), 'Discard leaves the library as it was');
  assert.equal(wiring.adapter.changeLibrary.mock.calls.length, 0);
});

it('maps a draft\'s columns in the side panel, copies them to the worksheets with the same headers and adds it to the library', async () => {
  const sheet = (id: string, name: string) => ({ id, name, width: 2, hidden: [], rows: [{ id: `${id}:h`, cells: [{ value: 'Contact' }, { value: 'Note' }] }, { id: `${id}:r`, cells: [{ value: 'avery@example.test' }, { value: 'x' }] }] });
  wiring.read = async () => ({ name: 'July.xlsx', themes: [], hasFormulas: false, sheets: [sheet('july', 'July'), sheet('august', 'August')] });
  wiring.compatibility = { workflows: [{ requiredWorkbookFields: ['email'] }] };
  wiring.adapter.create = vi.fn(() => 'draft-key');
  wiring.adapter.save = vi.fn(async () => ({ state: 'confirmed' }));
  wiring.adapter.draft = vi.fn(() => ({ opened: { libraryId: 'added' } }));
  await render();
  await pick('July.xlsx');
  const panel = host.querySelector('aside[aria-label="Columns"]');
  assert.ok(panel);
  assert.match(panel.textContent ?? '', /0 of 1/u);
  await click(panel.querySelector('button[aria-label="Email column, not mapped"]'));
  assert.ok(host.querySelector('th[data-marked]') === null, 'an unmapped field marks no column');
  await click([...document.body.querySelectorAll('[role="menuitemradio"]')].find(node => node.textContent?.startsWith('Contact')));
  assert.equal(host.querySelector('th[data-marked]')?.textContent, 'Contact', 'the picked column is marked');
  await click(button('Use for all 2 worksheets'));
  await click(host.querySelector('button[aria-label="Worksheet"]'));
  assert.deepEqual([...host.querySelectorAll('ul[aria-label="Worksheets"] button')].map(node => node.textContent), ['July1 of 1', 'August1 of 1']);
  await click(button('Add to library'));
  const saved = wiring.adapter.save.mock.calls.at(-1)?.[1] as EditableWorkbook;
  assert.deepEqual(saved.sheets.map(item => item.columnBindings?.[0]?.fieldId), ['email', 'email']);
  assert.equal(saved.name, 'July');
  assert.ok(host.querySelector('li[aria-label="Roster.xlsx"]'), 'back on the library');
});

it('bounds a large preview while reaching, finding, mapping and copying rows outside its first view', async () => {
  const rowCount = 3_000;
  const rows = [{ id: 'header', cells: [{ value: 'Contact' }, { value: 'Note' }] }, ...Array.from({ length: rowCount }, (_, index) => ({
    id: `row-${index}`, cells: [{ value: `Contact ${index + 1}` }, { value: index === rowCount - 1 ? 'Last result' : 'Example' }],
  }))];
  const inactiveValue = vi.fn(() => 'Archive only');
  wiring.read = async () => ({ name: 'Large.xlsx', themes: [], hasFormulas: false, sheets: [
    { id: 'current', name: 'Current', width: 2, hidden: [], rows },
    { id: 'archive', name: 'Archive', width: 2, hidden: [], rows: [...rows.slice(0, -1), { id: 'archive-row', cells: [{ get value() { return inactiveValue(); } }, { value: 'Archived' }] }] },
  ] });
  wiring.compatibility = { workflows: [{ requiredWorkbookFields: ['email'] }] };
  await render();
  await pick('Large.xlsx');
  const table = host.querySelector('section[aria-label="Preview"] table');
  assert.ok(table);
  assert.ok(table.querySelectorAll('tbody tr').length < 100, 'only a bounded window mounts');
  assert.doesNotMatch(table.textContent ?? '', /Last result/u);
  assert.equal(inactiveValue.mock.calls.length, 0, 'worksheet labels use headers and bindings');

  const scroller = table.parentElement;
  assert.ok(scroller);
  await act(async () => {
    scroller.scrollTop = 1_600;
    scroller.dispatchEvent(new Event('scroll'));
  });
  const firstVisibleNumber = table.querySelector('tbody tr:not([aria-hidden]) td:first-child')?.textContent;
  assert.ok(Number(firstVisibleNumber) > 1, 'scrolling advances the window');
  assert.ok(table.querySelectorAll('tbody tr').length < 100);

  const search = host.querySelector<HTMLInputElement>('input[aria-label="Search this sheet"]');
  assert.ok(search);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'last result');
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.equal(scroller.scrollTop, 0);
  const match = [...table.querySelectorAll('tbody tr')].find(row => row.textContent?.includes('Last result'));
  assert.equal(match?.textContent, '3000Contact 3000Last result');

  await click(host.querySelector('button[aria-label="Email column, not mapped"]'));
  await click([...document.body.querySelectorAll('[role="menuitemradio"]')].find(node => node.textContent?.startsWith('Contact')));
  assert.equal(table.querySelector('th[data-marked]')?.textContent, 'Contact');
  await click(button('Use for all 2 worksheets'));
  await click(host.querySelector('button[aria-label="Worksheet"]'));
  assert.deepEqual([...host.querySelectorAll('ul[aria-label="Worksheets"] button')].map(node => node.textContent), ['Current1 of 1', 'Archive1 of 1']);
  assert.equal(inactiveValue.mock.calls.length, 0, 'applying mappings does not format inactive rows');

  const write = vi.fn(async (_items: { formats: Record<string, Blob> }[]) => {});
  vi.stubGlobal('ClipboardItem', class { constructor(readonly formats: Record<string, Blob>) {} });
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } });
  try {
    const [contact, note] = table.querySelectorAll('tbody td:not(:first-child)');
    assert.ok(contact && note);
    await act(async () => {
      contact.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    await act(async () => {
      note.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, shiftKey: true }));
      window.dispatchEvent(new MouseEvent('mouseup'));
    });
    await click(button('Copy'));
    assert.equal(write.mock.calls.length, 1);
    assert.equal(await write.mock.calls[0][0][0].formats['text/plain'].text(), 'Contact 3000\tLast result');
  } finally {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else Reflect.deleteProperty(navigator, 'clipboard');
  }
});

it('brings a mapped column outside a wide preview window into view', async () => {
  const width = 80;
  wiring.read = async () => ({ name: 'Wide.xlsx', themes: [], hasFormulas: false, sheets: [{ id: 'wide', name: 'Wide', width, hidden: [], rows: [
    { id: 'header', cells: Array.from({ length: width }, (_, column) => ({ value: `Heading ${column + 1}` })) },
    { id: 'sample', cells: Array.from({ length: width }, (_, column) => ({ value: `Value ${column + 1}` })) },
  ] }] });
  wiring.compatibility = { workflows: [{ requiredWorkbookFields: ['email'] }] };
  await render();
  await pick('Wide.xlsx');
  const table = host.querySelector('section[aria-label="Preview"] table');
  assert.ok(table);
  assert.ok(table.querySelectorAll('thead th').length < 30);
  assert.doesNotMatch(table.textContent ?? '', /Heading 80/u);
  await click(host.querySelector('button[aria-label="Email column, not mapped"]'));
  await click([...document.body.querySelectorAll('[role="menuitemradio"]')].find(node => node.textContent?.startsWith('Heading 80')));
  assert.equal(table.querySelector('th[data-marked]')?.textContent, 'Heading 80');
  assert.equal(table.querySelector('td[data-marked]')?.textContent, 'Value 80');
  assert.ok(table.querySelectorAll('thead th').length < 30);
});

it('locks Discard while Add saves, and adds the next file as itself after an unconfirmed add was discarded', async () => {
  const sheet = { id: 'people', name: 'People', width: 1, hidden: [], rows: [{ id: 'h', cells: [{ value: 'Email' }] }, { id: 'r', cells: [{ value: 'avery@example.test' }] }] };
  wiring.read = async () => ({ name: 'file', themes: [], hasFormulas: false, sheets: [sheet] });
  let release!: (result: { state: string; reason?: string }) => void;
  wiring.adapter.create = vi.fn((document: EditableWorkbook) => document.name);
  wiring.adapter.save = vi.fn(() => new Promise(resolve => { release = resolve; }));
  wiring.adapter.draft = vi.fn(() => ({ opened: { libraryId: 'added' } }));
  wiring.adapter.close = vi.fn();
  await render();
  await pick('A.csv');
  await click(button('Add to library'));
  assert.equal(button('Discard')?.disabled, true, 'a discarded draft cannot still join the library');
  assert.equal(button('Spreadsheets') === undefined, true, 'nor leave through the breadcrumb');
  await act(async () => { release({ state: 'uncertain', reason: 'lost' }); });
  assert.match(document.body.textContent ?? '', /Still confirming A/u);
  await click(button('Discard'));
  assert.deepEqual(wiring.adapter.close.mock.calls, [['A']]);
  await pick('B.csv');
  await click(button('Add to library'));
  await act(async () => { release({ state: 'confirmed' }); });
  assert.deepEqual(wiring.adapter.create.mock.calls.map(([document]) => (document as EditableWorkbook).name), ['A', 'B']);
  assert.match(document.body.textContent ?? '', /Added B/u);
  assert.doesNotMatch(document.body.textContent ?? '', /Added A/u);
});

it('retains an unconfirmed import when reopened and adds the next file after Discard', async () => {
  const sheet = { id: 'people', name: 'People', width: 1, hidden: [], rows: [{ id: 'h', cells: [{ value: 'Email' }] }, { id: 'r', cells: [{ value: 'avery@example.test' }] }] };
  wiring.read = async () => ({ name: 'file', themes: [], hasFormulas: false, sheets: [sheet] });
  wiring.adapter.create = vi.fn((document: EditableWorkbook) => document.name);
  wiring.adapter.save = vi.fn().mockResolvedValueOnce({ state: 'uncertain', reason: 'lost' }).mockResolvedValue({ state: 'confirmed' });
  wiring.adapter.draft = vi.fn(() => ({ opened: { libraryId: 'added' } }));
  wiring.adapter.close = vi.fn();
  await render();
  await pick('A.csv');
  await click(button('Add to library'));
  await act(async () => root?.unmount()); root = createRoot(host);
  await render();
  assert.equal(host.querySelector<HTMLInputElement>('input[aria-label="Name"]')?.value, 'A');
  await click(button('Discard'));
  await pick('B.csv');
  await click(button('Add to library'));
  assert.deepEqual(wiring.adapter.create.mock.calls.map(([document]) => (document as EditableWorkbook).name), ['A', 'B']);
  assert.match(document.body.textContent ?? '', /Added B/u);
});

it('shows a failure notice with one Retry button when the list cannot be read', async () => {
  wiring.error = 'down'; await render();
  assert.match(host.textContent ?? '', /Couldn't load spreadsheets\./);
  const retry = [...host.querySelectorAll('button')].filter(node => node.textContent?.trim() === 'Retry');
  assert.equal(retry.length, 1);
  await click(retry[0]);
  assert.equal(wiring.adapter.refreshCatalog.mock.calls.length, 1);
});

it('titles a failed sync as a sync', async () => {
  await render();
  await click(host.querySelector('button[aria-label="Actions for Roster.xlsx"]'));
  await click([...document.body.querySelectorAll('[role="menuitem"]')].find(node => node.textContent?.trim() === 'Sync now'));
  assert.match(document.body.textContent ?? '', /Couldn't sync Roster\.xlsx/);
  assert.doesNotMatch(document.body.textContent ?? '', /Couldn't save the change/);
});

it('puts the unconfirmed notice under the heading, not above it', async () => {
  wiring.pending = ['roster']; await render();
  const heading = host.querySelector('h1');
  assert.ok(heading);
  const notice = [...host.querySelectorAll('span')].find(node => /isn't confirmed yet/.test(node.textContent ?? ''));
  assert.ok(notice);
  assert.ok(heading.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING);
});

it('offers Import inside an empty library', async () => {
  wiring.catalog = []; await render();
  assert.match(host.textContent ?? '', /No spreadsheets yet/);
  assert.ok([...host.querySelectorAll('button')].some(button => button.textContent?.trim() === 'Import' && button.closest('header') === null));
});

it('hides the search box in an empty library', async () => {
  wiring.catalog = []; await render();
  assert.equal(host.querySelector('input[aria-label="Search spreadsheets"]') === null, true);
});
