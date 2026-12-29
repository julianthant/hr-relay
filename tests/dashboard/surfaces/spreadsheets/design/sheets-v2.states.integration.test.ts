// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, it, vi } from 'vitest';
import { WorkbookLibraryEntrySchema, WorkbookLocalImportRequestSchema } from '../../../../../src/models/dashboard/workbook-library.js';
import type { EditableWorkbook } from '../../../../../src/rules/spreadsheets/workbook-io.js';
import { ToastProvider, TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';
import { createDashboardClient, type DashboardClient } from '../../../../../src/dashboard/client/index.js';
import { DashboardAccessContext } from '../../../../../src/dashboard/state/client-context-model.js';
import { DashboardClientProvider } from '../../../../../src/dashboard/state/client-context.js';
import { disposeHttpRouteHarness, harness } from '../../../../support/helpers/backend/http-route-harness.js';
const wiring = vi.hoisted(() => ({ live: false, adapter: {} as Record<string, ReturnType<typeof vi.fn>>,
  catalog: [] as unknown[], loading: false, error: undefined as string | undefined, pending: [] as string[],
  draft: undefined as { document: EditableWorkbook; opened?: { workbook: EditableWorkbook }; phase?: 'saved' } | undefined,
  compatibility: undefined as unknown, read: (): Promise<EditableWorkbook> => new Promise<never>(() => {}) }));
const LINK = 'https://relay-audit-fixture-six-1.sharepoint.com/sites/hr/roster.xlsx';
const make = (libraryId: string, name: string, options: { pinned?: boolean; linked?: boolean } = {}) => WorkbookLibraryEntrySchema.parse({ libraryId, version: 2, name, updatedAt: '2026-11-02T00:00:00Z', rowCount: 1,
  worksheets: [{ id: 'people', name: 'People' }], metadata: { typeId: 't', sharePoint: options.linked ? { url: LINK, verifiedAt: '2026-11-01T00:00:00Z' } : null },
  type: { id: 't', name: 'Roster', keyFieldId: 'email', fields: ['email'], defaultWorkbookId: 'roster' },
  state: { libraryId, revision: 1, removed: false, origin: { kind: 'local' }, pinned: options.pinned ?? false, tags: [] } });
vi.mock('../../../../../src/dashboard/state/spreadsheet-wiring-adapter.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../../../src/dashboard/state/spreadsheet-wiring-adapter.js')>();
  return { useSpreadsheetWiringAdapter: (...args: Parameters<typeof actual.useSpreadsheetWiringAdapter>) => wiring.live
    ? actual.useSpreadsheetWiringAdapter(...args)
    : ({ adapter: wiring.adapter, currentPanel: () => true, catalog: wiring.catalog, compatibility: wiring.compatibility, catalogLoading: wiring.loading,
    catalogError: wiring.error, openError: undefined, draft: wiring.draft, pendingLibraries: wiring.pending }),
  };
});
vi.mock('../../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-import-client.js', () => ({ importSpreadsheetInWorker: () => wiring.read() }));
const { SheetsV2 } = await import('../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js');
Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
let root: Root | undefined;
let host: HTMLElement;
beforeEach(() => {
  wiring.live = false;
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  wiring.adapter = { changeLibrary: vi.fn(async () => ({ state: 'refused', message: 'No.' })), refreshCatalog: vi.fn(async () => undefined), snapshot: vi.fn(() => ({ catalog: wiring.catalog, pendingLibraries: wiring.pending })) };
  wiring.adapter.prepareMapping = vi.fn(() => async () => () => true);
  wiring.catalog = [make('roster', 'Roster.xlsx', { pinned: true, linked: true })];
  wiring.loading = false; wiring.error = undefined; wiring.pending = []; wiring.draft = undefined;
  wiring.compatibility = undefined; wiring.read = () => new Promise<never>(() => {});
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; host.remove(); document.body.innerHTML = ''; vi.unstubAllGlobals(); });
afterEach(disposeHttpRouteHarness);
const render = (client?: DashboardClient, access: 'installed' | 'sample' | 'unavailable' | 'loading' = 'installed') => act(async () => {
  const view = createElement(ToastProvider, null, createElement(TooltipProvider, null, createElement(SheetsV2)));
  const page = createElement(DashboardAccessContext.Provider, { value: access }, view);
  root?.render(client ? createElement(DashboardClientProvider, { client, children: page }) : page);
});
const click = (element: Element | null | undefined) => { assert.ok(element); return act(async () => { (element as HTMLElement).click(); }); };
it('keeps the toolbar in place while the list is first read, with hidden placeholders and no guessed spreadsheet', async () => {
  wiring.loading = true; await render();
  const frame = host.querySelector('[role="status"][aria-busy="true"][aria-label="Loading spreadsheets"]');
  assert.ok(frame);
  assert.ok(frame.classList.contains('invisible'), 'placeholders wait for the short delay');
  assert.ok(host.querySelector('input[aria-label="Search spreadsheets"]'));
  assert.ok(host.querySelector('button[aria-label="Filter by tag"]'));
  assert.ok(button('Import'));
  assert.equal(host.querySelector('li[data-sheet]') === null, true);
});
it('shows an opening sheet\'s heading at once and a loading frame only where its grid will be', async () => {
  await render();
  await click(host.querySelector('li[aria-label="Roster.xlsx"]'));
  const frame = host.querySelector('[role="status"][aria-busy="true"][aria-label="Opening Roster.xlsx"]');
  assert.ok(frame);
  const heading = [...host.querySelectorAll('h1')].find(node => node.textContent === 'Roster.xlsx');
  assert.ok(heading, 'the name is already known from the list');
  assert.equal(frame.contains(heading), false);
  assert.ok(host.querySelector('button[aria-label="Unpin Roster.xlsx"]'), 'the heading actions are the opened sheet\'s');
  assert.ok(frame.querySelector('.ds-toolbar-row [data-slot="skeleton"]'), 'the search keeps its place');
  assert.ok(frame.querySelector('.sv2-card [data-slot="skeleton"]'));
});
it('keeps the opened sheet\'s heading mounted, focus included, when its workbook arrives', async () => {
  await render();
  await click(host.querySelector('li[aria-label="Roster.xlsx"]'));
  const pin = host.querySelector<HTMLButtonElement>('button[aria-label="Unpin Roster.xlsx"]');
  assert.ok(pin);
  pin.focus();
  wiring.draft = { document: { name: 'Roster.xlsx', themes: [], hasFormulas: false, sheets: [{ id: 'people', name: 'People', width: 2, hidden: [], headerRow: 1,
    columnBindings: [{ id: 'email', sourceColumn: 0, sourceHeader: 'Email', fieldId: 'email', basis: 'manual' }],
    rows: [{ id: 'header', cells: [{ value: 'Email' }, { value: 'Name' }] }, { id: 'sample', cells: [{ value: 'avery@example.test' }, { value: 'Example, Avery' }] }] }] } };
  await render();
  assert.equal(host.querySelector('[aria-label="Opening Roster.xlsx"]') === null, true);
  assert.ok(host.querySelector('section[aria-label="Preview"]'), 'the grid replaced the loading frame');
  assert.equal(host.querySelector('button[aria-label="Unpin Roster.xlsx"]') === pin, true, 'the same heading node');
  assert.equal(document.activeElement === pin, true);
});
const pick = async (name: string) => {
  const input = host.querySelector<HTMLInputElement>('input[type="file"]');
  assert.ok(input);
  Object.defineProperty(input, 'files', { configurable: true, value: [{ name, size: 9_000, arrayBuffer: async () => new ArrayBuffer(1) }] });
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
};
const button = (text: string) => [...document.body.querySelectorAll('button')].find(node => node.textContent?.trim() === text);

it('offers column setup only with installed access and keeps the selected preview cell', async () => {
  const original: EditableWorkbook = { name: 'Roster.xlsx', themes: [], hasFormulas: false, sheets: [
    { id: 'people', name: 'People', width: 1, hidden: [], rows: [{ id: 'h', cells: [{ value: 'Contact' }] }, { id: 'r', cells: [{ value: 'Example' }] }] }] };
  let stored = original;
  wiring.draft = { document: original, opened: { workbook: original } };
  let dirty = false;
  const settling = Promise.withResolvers<{ state: 'confirmed' }>();
  wiring.adapter.draft = vi.fn(() => ({ phase: dirty ? 'edited' : 'saved', dirty, document: stored, opened: { workbook: original } }));
  wiring.adapter.change = vi.fn((_id: string, next: EditableWorkbook) => {
    stored = next;
    dirty = true;
  });
  wiring.adapter.save = vi.fn(() => settling.promise);
  wiring.compatibility = { workflows: [{ requiredWorkbookFields: ['email'] }] };
  await render(undefined, 'sample');
  await click(host.querySelector('li[aria-label="Roster.xlsx"]'));
  assert.doesNotMatch(host.textContent ?? '', /Sample dashboard is read-only/u);
  const columns = () => host.querySelector('aside[aria-label="Columns"]')?.textContent ?? '';
  assert.equal(columns(), 'Columns Not mapped');
  assert.doesNotMatch(columns(), /Email/u);
  await click(host.querySelector('aside[aria-label="Columns"] h3 button'));
  assert.match(document.body.querySelector('[role="dialog"][aria-label="Columns"]')?.textContent ?? '', /Not mappedEmail/u);
  assert.equal(button('Set up columns') === undefined, true);
  await render(undefined, 'unavailable');
  assert.equal(button('Set up columns') === undefined, true);
  await render();
  assert.equal(host.querySelector('button[aria-label="Email column, not mapped"]') === null, true);
  wiring.adapter.snapshot.mockReturnValueOnce({ catalog: wiring.catalog, catalogReadFailed: true, pendingLibraries: [] });
  await click(button('Set up columns'));
  assert.equal(wiring.adapter.change.mock.calls.length, 0);
  assert.equal(wiring.adapter.save.mock.calls.length, 0);
  await click(button('Set up columns'));
  assert.equal(wiring.adapter.change.mock.calls.length, 1);
  const cell = host.querySelector('tbody td:last-child');
  assert.ok(cell);
  await act(async () => { cell.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
  assert.equal(wiring.adapter.save.mock.calls.length, 1);
  await act(async () => {
    dirty = false;
    settling.resolve({ state: 'confirmed' });
  });
  wiring.draft = { document: stored, opened: { workbook: stored } };
  await render();
  assert.equal(host.querySelector('tbody td[data-selected]') === cell, true);
  assert.ok(host.querySelector('button[aria-label="Email column, not mapped"]'));
});

function workbookWithReservedColumns(rowCount: number): EditableWorkbook {
  const headers = ['Employee ID', 'Notes', 'Project code', 'Alternate ID'];
  const fieldIds = ['eid', 'roster.notes', 'roster.projectCode', null];
  const sheet: EditableWorkbook['sheets'][number] = {
    id: 'people', name: 'People', width: headers.length, hidden: [],
    columnBindings: headers.map((sourceHeader, column) => ({
      id: `col-${column}`, sourceColumn: column, sourceHeader, fieldId: fieldIds[column],
      basis: fieldIds[column] === null ? 'unmapped' : 'manual',
    })),
    rows: [{ id: 'header', cells: headers.map(value => ({ value })) },
      ...Array.from({ length: rowCount }, (_, index) => ({ id: `row-${index}`, cells: headers.map(() => ({ value: '' })) }))],
  };
  return { name: 'Roster.xlsx', themes: [], hasFormulas: false, sheets: [sheet] };
}

it('keeps a long worksheet list of a read-only spreadsheet in a short scrolling list', async () => {
  const sheets = Array.from({ length: 40 }, (_, index) => ({ ...workbookWithReservedColumns(1).sheets[0], id: `sheet-${index}`, name: `Sheet ${index + 1}` }));
  const workbook = { ...workbookWithReservedColumns(1), sheets };
  wiring.draft = { document: workbook, opened: { workbook } };
  await render(undefined, 'sample');
  await click(host.querySelector('li[aria-label="Roster.xlsx"]'));
  await click(host.querySelector('aside[aria-label="Columns"] button[aria-label="Worksheet"]'));
  const rows = document.body.querySelectorAll('[role="menu"][aria-label="Worksheets"] [role="menuitemradio"]');
  assert.equal(rows.length, 40);
  const list = rows[0].closest('[role="group"]')?.parentElement;
  assert.equal(list?.classList.contains('max-h-[280px]'), true);
  assert.equal(list?.classList.contains('overflow-y-auto'), true);
});

it.each([1, 40])('reserves existing mappings outside the workflow until explicitly cleared with %i preview rows', async rowCount => {
  const workbook = workbookWithReservedColumns(rowCount);
  const settling = Promise.withResolvers<{ state: 'confirmed' }>();
  let stored = workbook;
  let dirty = false;
  wiring.draft = { document: stored, opened: { workbook } };
  wiring.compatibility = { workflows: [{ requiredWorkbookFields: ['eid'] }] };
  wiring.adapter.draft = vi.fn(() => ({ phase: dirty ? 'edited' : 'saved', dirty, document: stored }));
  wiring.adapter.change = vi.fn((_id: string, next: EditableWorkbook) => {
    stored = next;
    dirty = true;
  });
  wiring.adapter.save = vi.fn(async () => {
    dirty = false;
    return { state: 'confirmed' };
  }).mockImplementationOnce(async () => {
    const result = await settling.promise;
    dirty = false;
    return result;
  });
  const pickField = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  const options = () => [...document.body.querySelectorAll('[data-slot="dropdown-menu-content"][data-open] [role="menuitemradio"]')];
  const optionLabels = () => options().map(option => option.textContent?.trim());

  await render(undefined, 'sample');
  await click(host.querySelector('li[aria-label="Roster.xlsx"]'));
  let panel = host.querySelector('aside[aria-label="Columns"]');
  assert.ok(panel);
  await click(panel.querySelector('h3 button'));
  for (const access of ['sample', 'unavailable', 'loading'] as const) {
    await render(undefined, access);
    const names = document.body.querySelector('[role="dialog"][aria-label="Columns"]')?.textContent ?? '';
    assert.match(names, /NotesNotes/u);
    assert.match(names, /roster\.projectCodeProject code/u);
    assert.ok(document.body.querySelector('button[data-mapping-field]') === null, `mapping controls should be absent with ${access} access`);
  }
  assert.equal(wiring.adapter.change.mock.calls.length, 0);

  await render();
  panel = host.querySelector('aside[aria-label="Columns"]');
  assert.ok(panel);
  const employee = pickField('Employee ID column, Employee ID');
  assert.ok(employee);
  employee.focus();
  await act(async () => employee.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
  assert.deepEqual(optionLabels(), ['Employee ID', 'Alternate ID', 'None']);
  await act(async () => options()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));

  const notes = pickField('Notes column, Notes');
  assert.ok(notes);
  notes.focus();
  await act(async () => notes.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
  assert.deepEqual(optionLabels(), ['Notes', 'None']);
  await click(options().find(option => option.textContent?.trim() === 'None'));
  assert.deepEqual(stored.sheets[0].columnBindings?.map(binding => binding.fieldId), ['eid', null, 'roster.projectCode', null]);
  await act(async () => { settling.resolve({ state: 'confirmed' }); });
  wiring.draft = { document: stored, opened: { workbook: stored } };
  await render();
  const focused = document.activeElement;
  assert.ok(focused === panel.querySelector('h3'), `clearing Notes should focus the Columns heading, active tag is ${focused?.tagName ?? 'none'}`);
  assert.ok(pickField('Notes column, Notes') === null, 'the Notes picker should disappear after clearing its saved mapping');

  await click(employee);
  assert.deepEqual(optionLabels(), ['Employee ID', 'Notes', 'Alternate ID', 'None']);
  await click(options().find(option => option.textContent?.trim() === 'Notes'));
  assert.deepEqual(stored.sheets[0].columnBindings?.map(binding => binding.fieldId), [null, 'eid', 'roster.projectCode', null]);
  assert.equal(wiring.adapter.save.mock.calls.length, 2);
});

it('preserves focus moved to worksheet search while saving a cleared reserved column', async () => {
  const workbook = workbookWithReservedColumns(1);
  const settling = Promise.withResolvers<{ state: 'confirmed' }>();
  let stored = workbook;
  let dirty = false;
  wiring.draft = { document: workbook, opened: { workbook } };
  wiring.compatibility = { workflows: [{ requiredWorkbookFields: ['eid'] }] };
  wiring.adapter.draft = vi.fn(() => ({ phase: dirty ? 'edited' : 'saved', dirty, document: stored }));
  wiring.adapter.change = vi.fn((_id: string, next: EditableWorkbook) => {
    stored = next;
    dirty = true;
  });
  wiring.adapter.save = vi.fn(() => settling.promise);

  await render();
  await click(host.querySelector('li[aria-label="Roster.xlsx"]'));
  const notes = host.querySelector<HTMLButtonElement>('button[aria-label="Notes column, Notes"]');
  const search = host.querySelector<HTMLInputElement>('input[aria-label="Search this sheet"]');
  assert.ok(notes && search);
  notes.focus();
  await act(async () => notes.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
  const none = [...document.body.querySelectorAll('[data-slot="dropdown-menu-content"][data-open] [role="menuitemradio"]')]
    .find(option => option.textContent?.trim() === 'None');
  await click(none);
  assert.equal(wiring.adapter.save.mock.calls.length, 1);
  assert.ok(notes.isConnected, 'the Notes picker should remain before the updated workbook is published');
  await act(async () => { search.focus(); });
  assert.ok(document.activeElement === search, `search should retain focus while the save is pending, active tag is ${document.activeElement?.tagName ?? 'none'}`);

  await act(async () => {
    dirty = false;
    settling.resolve({ state: 'confirmed' });
  });
  wiring.draft = { document: stored, opened: { workbook: stored } };
  await render();
  assert.equal(notes.isConnected, false);
  assert.ok(document.activeElement === search, `confirming the clear should preserve search focus, active tag is ${document.activeElement?.tagName ?? 'none'}`);
});

it('saves the prepared workbook and tags with one Add to library write and replays that import after a lost receipt', async () => {
  const { app } = await harness();
  const writes: { path: string; body: unknown }[] = [];
  const client = createDashboardClient({ baseUrl: 'http://localhost', fetchImpl: async (url, init) => {
    const path = new URL(String(url)).pathname;
    const isWrite = init?.method === 'POST';
    if (isWrite) {
      assert.ok(typeof init.body === 'string');
      writes.push({ path, body: JSON.parse(init.body) });
    }
    const response = await app.request(String(url), { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), host: 'localhost', origin: 'http://localhost' } });
    if (isWrite && writes.length === 1 && response.ok) throw new Error('Lost import response after commit');
    return response;
  } });
  wiring.live = true;
  wiring.read = async () => ({ name: 'August.csv', themes: [], hasFormulas: false, sheets: [{
    id: 'people', name: 'People', width: 1, hidden: [],
    rows: [{ id: 'h', cells: [{ value: 'Employee ID' }] }, { id: 'r', cells: [{ value: '10000001' }] }],
  }] });
  await render(client);
  await pick('August.csv');
  await click(host.querySelector('button[aria-label="Add a tag to August"]'));
  const tag = document.body.querySelector('input[aria-label="Find or create a tag"]');
  assert.ok(tag);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(tag, 'Quarterly');
    tag.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click([...document.body.querySelectorAll('[role="menuitem"]')].find(item => item.textContent === 'Create “Quarterly”'));
  await click(button('Add to library'));
  assert.deepEqual(writes.map(write => write.path), ['/api/v1/workbooks/import']);
  const request = WorkbookLocalImportRequestSchema.parse(writes[0].body);
  assert.ok(request.importId);
  assert.deepEqual(request.tags, ['Quarterly']);
  await vi.waitFor(() => assert.match(document.body.textContent ?? '', /Choose Add to library to check the save/u));
  const [saved] = await client.workbookCatalog();
  assert.ok(saved);
  assert.deepEqual(saved.state.tags, ['Quarterly']);
  const opened = await client.workbookOpen(saved.libraryId);
  assert.equal(opened.workbook.name, 'August');
  assert.equal(opened.workbook.sheets[0].rows[1].cells[0].value, '10000001');
  assert.equal(opened.workbook.sheets[0].columnBindings?.[0]?.fieldId, 'eid');

  await click(button('Add to library'));
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1], writes[0]);
  assert.deepEqual((await client.workbookCatalog()).map(entry => [entry.libraryId, entry.state.tags]), [[saved.libraryId, ['Quarterly']]]);
  await vi.waitFor(() => assert.match(host.querySelector('li[aria-label="August"]')?.textContent ?? '', /Quarterly/u));
  await vi.waitFor(() => assert.equal(document.querySelector('[data-slot="toast-title"]')?.textContent, 'Spreadsheet imported'));
});

it('opens a picked file as a draft page whose grid waits for the read, with Add to library off until then', async () => {
  await render();
  await pick('Large roster.csv');
  assert.equal(host.querySelector<HTMLInputElement>('input[aria-label="Name"]')?.value, 'Large roster');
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
  wiring.adapter.importLocal = vi.fn(async () => ({ state: 'confirmed' }));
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
  assert.deepEqual([...document.body.querySelectorAll('[role="menu"][aria-label="Worksheets"] [role="menuitemradio"]')].map(node => node.textContent), ['July1 of 1', 'August1 of 1']);
  await click(button('Add to library'));
  const saved = wiring.adapter.importLocal.mock.calls.at(-1)?.[1] as EditableWorkbook;
  assert.deepEqual(saved.sheets.map(item => item.columnBindings?.[0]?.fieldId), ['email', 'email']);
  assert.equal(saved.name, 'July');
  assert.ok(host.querySelector('li[aria-label="Roster.xlsx"]'), 'back on the library');
});

it('shows competing and blank headers separately from ordinary unmapped columns', async () => {
  const sheet = (id: string, name: string, headers: string[]) => ({
    id, name, width: headers.length, hidden: [], headerRow: 2,
    columnBindings: headers.map((sourceHeader, column) => ({
      id: `${id}-${column}`, sourceColumn: column, sourceHeader, fieldId: null, basis: 'unmapped' as const,
    })),
    rows: [
      { id: 'intro', cells: ['Title', '', ''].map(value => ({ value })) },
      { id: 'header', cells: headers.map(value => ({ value })) },
      { id: 'row', cells: ['10000001', '10000002', 'Review later'].map(value => ({ value })) },
    ],
  });
  const workbook: EditableWorkbook = { name: 'Roster.xlsx', themes: [], hasFormulas: false, sheets: [
    sheet('people', 'People', [' Employee ID ', 'UCPath ID', 'Other']),
    sheet('blank', 'Blank', ['', ' ', '']),
  ] };
  wiring.draft = { document: workbook, opened: { workbook } };
  wiring.compatibility = { workflows: [{ requiredWorkbookFields: ['eid'] }] };
  wiring.adapter.change = vi.fn();
  wiring.adapter.save = vi.fn();
  await render();
  await click(host.querySelector('li[aria-label="Roster.xlsx"]'));
  const headers = () => [...host.querySelectorAll('th[scope="col"]')];
  assert.deepEqual(headers().map(header => header.textContent?.includes('Several matches')), [true, true, false]);
  assert.equal(headers()[0]?.firstElementChild?.textContent, ' Employee ID ');
  const field = host.querySelector('button[aria-label="Employee ID column, not mapped"]');
  await click(field);
  const options = [...document.body.querySelectorAll('[role="menuitemradio"]')];
  const competing = options.filter(option => option.textContent?.includes('Several matches'));
  assert.equal(competing.length, 2);
  assert.ok(competing[0].textContent?.startsWith('Employee ID'));
  assert.ok(competing[1].textContent?.startsWith('UCPath ID'));
  const ordinary = options.find(option => option.textContent?.startsWith('Other'));
  assert.ok(ordinary);
  assert.doesNotMatch(ordinary.textContent ?? '', /Several matches/u);

  await render(undefined, 'sample');
  assert.equal(host.contains(field), false);
  assert.match(headers()[1]?.textContent ?? '', /Several matches/u);
  await click(host.querySelector('button[aria-label="Worksheet"]'));
  await click([...document.body.querySelectorAll('[role="menu"][aria-label="Worksheets"] [role="menuitemradio"]')].find(item => item.textContent?.startsWith('Blank')));
  assert.equal(host.querySelector('section[aria-label="Preview"] [role="status"]')?.textContent, 'Invalid header row. All header cells are blank.');
  assert.deepEqual(headers().map(header => header.textContent), ['Column A', 'Column B', 'Column C']);
  assert.match(host.querySelector('tbody')?.textContent ?? '', /Review later/u);
  assert.equal(wiring.adapter.change.mock.calls.length, 0);
  assert.equal(wiring.adapter.save.mock.calls.length, 0);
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
  assert.deepEqual([...document.body.querySelectorAll('[role="menu"][aria-label="Worksheets"] [role="menuitemradio"]')].map(node => node.textContent), ['Current1 of 1', 'Archive1 of 1']);
  assert.equal(inactiveValue.mock.calls.length, 0, 'applying mappings does not format inactive rows');

  const write = vi.fn(async (_items: { formats: Record<string, Blob> }[]) => {});
  vi.stubGlobal('ClipboardItem', class { constructor(readonly formats: Record<string, Blob>) {} });
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } });
  try {
    const [contact, note] = table.querySelectorAll('tbody td:not(:first-child)');
    assert.ok(contact && note);
    await act(async () => contact.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    await act(async () => {
      note.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, shiftKey: true }));
      window.dispatchEvent(new MouseEvent('mouseup'));
    });
    assert.equal(button('Copy') === undefined, true);
    await act(async () => note.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true })));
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
  let release!: (result: { state: string; message?: string }) => void;
  wiring.adapter.importLocal = vi.fn(() => new Promise(resolve => { release = resolve; }));
  await render();
  await pick('A.csv');
  await click(button('Add to library'));
  assert.equal(button('Discard')?.disabled, true, 'a discarded draft cannot still join the library');
  assert.equal(button('Spreadsheets')?.disabled, true, 'nor leave through the Spreadsheets link');
  await act(async () => { release({ state: 'uncertain', message: 'lost' }); });
  assert.match(document.body.textContent ?? '', /Choose Add to library to check the save/u);
  assert.ok(document.querySelector('[data-slot="toast-title"]') === null);
  await click(button('Discard'));
  assert.equal(wiring.adapter.refreshCatalog.mock.calls.length, 1);
  await pick('B.csv');
  await click(button('Add to library'));
  await act(async () => { release({ state: 'confirmed' }); });
  assert.deepEqual(wiring.adapter.importLocal.mock.calls.map(([, document]) => (document as EditableWorkbook).name), ['A', 'B']);
  assert.notEqual(wiring.adapter.importLocal.mock.calls[0][0], wiring.adapter.importLocal.mock.calls[1][0]);
  assert.equal(document.querySelector('[data-slot="toast-title"]')?.textContent, 'Spreadsheet imported');
});

it('retains an unconfirmed import when reopened and adds the next file after Discard', async () => {
  const sheet = { id: 'people', name: 'People', width: 1, hidden: [], rows: [{ id: 'h', cells: [{ value: 'Email' }] }, { id: 'r', cells: [{ value: 'avery@example.test' }] }] };
  wiring.read = async () => ({ name: 'file', themes: [], hasFormulas: false, sheets: [sheet] });
  wiring.adapter.importLocal = vi.fn().mockResolvedValueOnce({ state: 'uncertain', message: 'lost' }).mockResolvedValue({ state: 'confirmed' });
  await render();
  await pick('A.csv');
  await click(button('Add to library'));
  await act(async () => root?.unmount()); root = createRoot(host);
  await render();
  assert.equal(host.querySelector<HTMLInputElement>('input[aria-label="Name"]')?.value, 'A');
  await click(button('Discard'));
  await pick('B.csv');
  await click(button('Add to library'));
  assert.deepEqual(wiring.adapter.importLocal.mock.calls.map(([, document]) => (document as EditableWorkbook).name), ['A', 'B']);
  assert.equal(document.querySelector('[data-slot="toast-title"]')?.textContent, 'Spreadsheet imported');
});

it('shows a failure notice with one Retry button when the list cannot be read', async () => {
  wiring.error = 'down'; await render();
  assert.match(host.textContent ?? '', /Could not load spreadsheets/);
  const retry = [...host.querySelectorAll('button')].filter(node => node.textContent?.trim() === 'Retry');
  assert.equal(retry.length, 1);
  await click(retry[0]);
  assert.equal(wiring.adapter.refreshCatalog.mock.calls.length, 1);
});

it.each([
  [undefined, 'Could not sync the spreadsheet'], ['WORKBOOK_STORAGE_FAILED', 'Could not sync the spreadsheet'],
  ['WORKBOOK_SYNC_IMPORT_FAILED', 'Choose a supported workbook'], ['WORKBOOK_METADATA_UNSUPPORTED', 'Save as plain values, then sync'],
  ['WORKBOOK_VERSION_CONFLICT', 'Workbook changed, sync again'], ['WORKBOOK_SYNC_LAYOUT_CHANGED', 'Restore the columns, then sync'],
  ['WORKBOOK_SYNC_CONTEXT_CHANGED', 'Settings changed, sync again'], ['WORKBOOK_SYNC_LINK_REQUIRED', 'Choose a direct workbook link'],
  ['WORKBOOK_SYNC_NOT_APPLIED', 'Changes not applied, sync again'], ['SHAREPOINT_SIGN_IN_FAILED', 'Sign in to SharePoint, then sync'],
  ['SHAREPOINT_LINK_UNSUPPORTED', 'Choose a direct workbook link'], ['SHAREPOINT_DOWNLOAD_FAILED', 'Download failed, sync again'],
  ['SHAREPOINT_DOWNLOAD_TOO_LARGE', 'The workbook is too large'],
])('shows the name-free sync remedy for %s', async (code, sentence) => {
  wiring.adapter.changeLibrary = vi.fn(async () => ({ state: 'refused', code, message: 'No' }));
  await render();
  await click(host.querySelector('button[aria-label="Actions for Roster.xlsx"]'));
  await click([...document.body.querySelectorAll('[role="menuitem"]')].find(node => node.textContent?.trim() === 'Sync now'));
  assert.equal(document.querySelector('[data-slot="toast-title"]')?.textContent, sentence);
  assert.doesNotMatch(document.body.textContent ?? '', /Could not save the change/);
});

it('offers Import inside an empty library', async () => {
  wiring.catalog = []; await render();
  assert.match(host.textContent ?? '', /No spreadsheets yet/);
  assert.ok([...host.querySelectorAll('button')].some(button => button.textContent?.trim() === 'Import' && button.closest('header') === null));
});

it('returns to a nearby row when the opened spreadsheet leaves the library', async () => {
  wiring.catalog = [make('roster', 'Roster.xlsx', { pinned: true }), make('keys', 'Keys.xlsx')];
  await render();
  await click(host.querySelector('li[aria-label="Roster.xlsx"]'));
  assert.equal(document.activeElement === button('Spreadsheets'), true);
  wiring.catalog = [make('keys', 'Keys.xlsx')];
  await render();
  assert.equal(host.querySelector('li[aria-label="Roster.xlsx"]') === null, true);
  assert.equal(document.activeElement === host.querySelector('li[aria-label="Keys.xlsx"]'), true);
});

it.each([{ catalogRefreshing: true }, { catalogError: 'down' }])('copies an installed mapping while the catalog reports %o', async state => {
  wiring.adapter.snapshot = vi.fn(() => ({ catalog: wiring.catalog, pendingLibraries: [], ...state }));
  wiring.adapter.copyMapping = vi.fn(async () => ({ state: 'confirmed' }));
  const sheet = (id: string) => ({ id, name: id, width: 1, hidden: [], headerRow: 1, rows: [{ id: `${id}-h`, cells: [{ value: 'Email' }] }],
    columnBindings: [{ id: `${id}-email`, sourceColumn: 0, sourceHeader: 'Email', fieldId: 'email', basis: 'manual' as const }] });
  wiring.draft = { phase: 'saved', document: { name: 'Roster.xlsx', themes: [], hasFormulas: false, sheets: [sheet('a'), sheet('b')] } };
  wiring.adapter.draft = vi.fn(() => wiring.draft);
  await render();
  await click(host.querySelector('li[aria-label="Roster.xlsx"]'));
  await click(button('Use for all 2 worksheets'));
  await vi.waitFor(() => assert.deepEqual(wiring.adapter.copyMapping.mock.calls, [['roster', 'a']]));
});
