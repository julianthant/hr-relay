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
import { DashboardClientError } from '../../../../../src/dashboard/client/errors.js';
import { sheetsStoryServer } from '../../../../support/fixtures/dashboard/spreadsheets-story-fixtures.js';
import { DashboardClientProvider } from '../../../../../src/dashboard/state/client-context.js';
import { disposeHttpRouteHarness, harness } from '../../../../support/helpers/backend/http-route-harness.js';

const wiring = vi.hoisted(() => ({ live: false, adapter: {} as Record<string, ReturnType<typeof vi.fn>>, catalog: [] as unknown[], loading: false, error: undefined as string | undefined, pending: [] as string[], draft: undefined as { document: EditableWorkbook } | undefined,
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
    : ({ adapter: wiring.adapter, catalog: wiring.catalog, compatibility: wiring.compatibility, catalogLoading: wiring.loading,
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
  wiring.catalog = [make('roster', 'Roster.xlsx', { pinned: true, linked: true })];
  wiring.loading = false; wiring.error = undefined; wiring.pending = []; wiring.draft = undefined;
  wiring.compatibility = undefined; wiring.read = () => new Promise<never>(() => {});
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; host.remove(); document.body.innerHTML = ''; vi.unstubAllGlobals(); });
afterEach(disposeHttpRouteHarness);
const render = (client?: DashboardClient, access: 'installed' | 'sample' | 'unavailable' = 'installed') => act(async () => {
  const view = createElement(ToastProvider, null, createElement(TooltipProvider, null, createElement(SheetsV2)));
  const page = createElement(DashboardAccessContext.Provider, { value: access }, view);
  root?.render(client ? createElement(DashboardClientProvider, { client, children: page }) : page);
});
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
  assert.match(document.body.textContent ?? '', /Still confirming August/u);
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
  const row = host.querySelector('li[aria-label="August"]');
  assert.match(row?.textContent ?? '', /Quarterly/u);
  assert.match(document.body.textContent ?? '', /Added August/u);
});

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
  assert.deepEqual([...host.querySelectorAll('ul[aria-label="Worksheets"] button')].map(node => node.textContent), ['July1 of 1', 'August1 of 1']);
  await click(button('Add to library'));
  const saved = wiring.adapter.importLocal.mock.calls.at(-1)?.[1] as EditableWorkbook;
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
  let release!: (result: { state: string; message?: string }) => void;
  wiring.adapter.importLocal = vi.fn(() => new Promise(resolve => { release = resolve; }));
  await render();
  await pick('A.csv');
  await click(button('Add to library'));
  assert.equal(button('Discard')?.disabled, true, 'a discarded draft cannot still join the library');
  assert.equal(button('Spreadsheets') === undefined, true, 'nor leave through the breadcrumb');
  await act(async () => { release({ state: 'uncertain', message: 'lost' }); });
  assert.match(document.body.textContent ?? '', /Still confirming A/u);
  await click(button('Discard'));
  assert.equal(wiring.adapter.refreshCatalog.mock.calls.length, 1);
  await pick('B.csv');
  await click(button('Add to library'));
  await act(async () => { release({ state: 'confirmed' }); });
  assert.deepEqual(wiring.adapter.importLocal.mock.calls.map(([, document]) => (document as EditableWorkbook).name), ['A', 'B']);
  assert.notEqual(wiring.adapter.importLocal.mock.calls[0][0], wiring.adapter.importLocal.mock.calls[1][0]);
  assert.match(document.body.textContent ?? '', /Added B/u);
  assert.doesNotMatch(document.body.textContent ?? '', /Added A/u);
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

it('offers Import inside an empty library', async () => {
  wiring.catalog = []; await render();
  assert.match(host.textContent ?? '', /No spreadsheets yet/);
  assert.ok([...host.querySelectorAll('button')].some(button => button.textContent?.trim() === 'Import' && button.closest('header') === null));
});

it('hides the search box in an empty library', async () => {
  wiring.catalog = []; await render();
  assert.equal(host.querySelector('input[aria-label="Search spreadsheets"]') === null, true);
});

const storyRow = () => host.querySelector<HTMLElement>('li[aria-label="Onboarding list.xlsx"]');

async function readyLibrary() {
  await vi.waitFor(() => assert.ok(storyRow()));
}

async function enterRow() {
  await readyLibrary();
  const row = storyRow();
  assert.ok(row);
  row.focus();
  const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  await act(async () => { row.dispatchEvent(event); });
  assert.equal(event.defaultPrevented, true);
}

async function readyPreview() {
  await vi.waitFor(() => assert.ok(host.querySelector('section[aria-label="Preview"]')));
}

it('consumes workbook-row Enter while leaving a nested button Enter alone', async () => {
  wiring.live = true;
  const { client } = sheetsStoryServer();
  await render(client);
  await readyLibrary();
  const pin = storyRow()?.querySelector<HTMLButtonElement>('button[aria-label^="Pin "], button[aria-label^="Unpin "]');
  assert.ok(pin);
  pin.focus();
  const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  await act(async () => { pin.dispatchEvent(event); });
  assert.equal(event.defaultPrevented, false);
  assert.equal(document.activeElement === pin, true);
  await enterRow();
  await readyPreview();
  assert.equal(document.activeElement === button('Back'), true);
});

it('announces a safe open error, focuses Retry and returns to the row after recovery', async () => {
  wiring.live = true;
  const { client } = sheetsStoryServer();
  const cause = new DashboardClientError({ kind: 'http', status: 503, message: '/private/synthetic-workbook read failed' });
  const served = { ...client };
  const workbookOpen = vi.spyOn(served, 'workbookOpen').mockRejectedValueOnce(cause);
  await render(served);
  await enterRow();
  await vi.waitFor(() => assert.match(host.querySelector('[role="alert"]')?.textContent ?? '', /This spreadsheet couldn't be opened\./u));
  assert.doesNotMatch(host.textContent ?? '', /private|synthetic-workbook/u);
  assert.equal(document.activeElement === button('Retry'), true);
  assert.equal(document.activeElement === button('Back'), false);
  await click(button('Retry'));
  await readyPreview();
  assert.equal(workbookOpen.mock.calls.length, 2);
  const back = button('Back');
  back?.focus();
  await click(back);
  assert.equal(document.activeElement === storyRow(), true);
  await enterRow();
  const breadcrumb = host.querySelector<HTMLElement>('nav[aria-label="Breadcrumb"] button');
  breadcrumb?.focus();
  await click(breadcrumb);
  assert.equal(document.activeElement === storyRow(), true);
});

it('keeps worksheet selection and reads across access changes without dispatching sample edits', async () => {
  wiring.live = true;
  const { client } = sheetsStoryServer();
  const served = { ...client };
  const workbookOpen = vi.spyOn(served, 'workbookOpen');
  const workbookLibraryAction = vi.spyOn(served, 'workbookLibraryAction');
  const workbookImport = vi.spyOn(served, 'workbookImport');
  const workbookCopyMapping = vi.spyOn(served, 'workbookCopyMapping');
  const workbookSave = vi.spyOn(served, 'workbookSave');
  const workbookClone = vi.spyOn(served, 'workbookClone');
  await render(served);
  await enterRow();
  await readyPreview();
  assert.ok(host.querySelector('button[aria-label^="Actions for "]'));
  await click(host.querySelector('button[aria-label="Worksheet"]'));
  const alternate = host.querySelectorAll('ul[aria-label="Worksheets"] button')[1];
  assert.ok(alternate);
  const alternateName = alternate.querySelector('span')?.textContent;
  assert.ok(alternateName);
  assert.notEqual(host.querySelector('button[aria-label="Worksheet"]')?.textContent, alternateName);
  await click(alternate);

  const chosen = host.querySelector('button[aria-label="Worksheet"]')?.textContent;
  assert.equal(chosen, alternateName);
  await render(served, 'unavailable');
  assert.match(host.textContent ?? '', /Dashboard environment is unavailable/u);
  assert.equal(host.querySelector('button[aria-label^="Actions for "]') === null, true);
  await render(served, 'sample');
  assert.equal(host.querySelector('button[aria-label="Worksheet"]')?.textContent, chosen);
  assert.ok(host.querySelector('section[aria-label="Preview"]'));
  assert.equal(host.querySelector('button[aria-label*=" column,"]') === null, true);
  assert.equal(button('Use for all 3 worksheets') === undefined, true);
  const preview = host.querySelector('section[aria-label="Preview"]');
  const cell = preview?.querySelector('tbody td:nth-child(2)');
  assert.ok(preview && cell);
  await act(async () => {
    cell.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    window.dispatchEvent(new MouseEvent('mouseup'));
  });
  assert.equal(button('Copy') === undefined, true);
  const copy = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true });
  await act(async () => { preview.dispatchEvent(copy); });
  assert.equal(copy.defaultPrevented, false);
  await click(button('Back'));
  assert.equal(host.querySelector('input[type="file"], button[aria-label^="Pin "], button[aria-label^="Unpin "], button[aria-label^="Add a tag"], a[href]') === null, true);
  assert.ok(host.querySelector('input[aria-label="Search spreadsheets"]'));
  assert.ok(host.querySelector('button[aria-label="Filter by tag"]'));
  assert.equal(workbookOpen.mock.calls.length, 1);
  assert.deepEqual([workbookLibraryAction, workbookImport, workbookCopyMapping, workbookSave, workbookClone].map(call => call.mock.calls.length), [0, 0, 0, 0, 0]);
});

it('preserves focus the operator moves outside while a workbook failure arrives', async () => {
  wiring.live = true;
  const { client } = sheetsStoryServer();
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof client.workbookOpen>>>();
  await render({ ...client, workbookOpen: () => pending.promise });
  await enterRow();
  const outside = document.createElement('button');
  document.body.append(outside);
  outside.focus();
  await act(async () => { pending.reject(new Error('synthetic failure')); });
  await vi.waitFor(() => assert.ok(host.querySelector('[role="alert"]')));
  assert.equal(document.activeElement === outside, true);
});

it.each([false, true])('focuses Retry on a failed sample pointer open unless Back was chosen manually (%s)', async manualBack => {
  wiring.live = true;
  const { client } = sheetsStoryServer();
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof client.workbookOpen>>>();
  await render({ ...client, workbookOpen: () => pending.promise }, 'sample');
  await readyLibrary();
  await click(storyRow());
  const back = button('Back');
  assert.ok(back);
  assert.equal(document.activeElement === back, true);
  if (manualBack) {
    const breadcrumb = host.querySelector<HTMLElement>('nav[aria-label="Breadcrumb"] button');
    assert.ok(breadcrumb);
    breadcrumb.focus();
    back.focus();
  }
  await act(async () => { pending.reject(new Error('synthetic failure')); });
  await vi.waitFor(() => assert.ok(host.querySelector('[role="alert"]')));
  assert.equal(document.activeElement === (manualBack ? back : button('Retry')), true);
});

it('keeps a sample library readable from the start without sending writes', async () => {
  wiring.live = true;
  const { client } = sheetsStoryServer();
  const served = { ...client };
  const workbookOpen = vi.spyOn(served, 'workbookOpen');
  const workbookLibraryAction = vi.spyOn(served, 'workbookLibraryAction');
  const workbookImport = vi.spyOn(served, 'workbookImport');
  const workbookCopyMapping = vi.spyOn(served, 'workbookCopyMapping');
  const workbookSave = vi.spyOn(served, 'workbookSave');
  const workbookClone = vi.spyOn(served, 'workbookClone');
  await render(served, 'sample');
  await readyLibrary();
  assert.match(host.textContent ?? '', /Sample dashboard is read-only/u);
  assert.equal(host.querySelector('input[type="file"], button[aria-label^="Pin "], button[aria-label^="Unpin "], button[aria-label^="Add a tag"], a[href]') === null, true);
  assert.equal(button('Import') === undefined, true);
  const search = host.querySelector<HTMLInputElement>('input[aria-label="Search spreadsheets"]');
  assert.ok(search);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'Onboarding');
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.ok(storyRow());
  await enterRow();
  await readyPreview();
  assert.equal(document.activeElement === button('Back'), true);
  await click(host.querySelector('button[aria-label="Worksheet"]'));
  const alternate = host.querySelectorAll('ul[aria-label="Worksheets"] button')[1];
  assert.ok(alternate);
  await click(alternate);
  assert.equal(host.querySelector('button[aria-label*=" column,"]') === null, true);
  const preview = host.querySelector('section[aria-label="Preview"]');
  const cell = preview?.querySelector('tbody td:nth-child(2)');
  assert.ok(preview && cell);
  await act(async () => {
    cell.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    window.dispatchEvent(new MouseEvent('mouseup'));
  });
  assert.equal(button('Copy') === undefined, true);
  const copy = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true });
  await act(async () => { preview.dispatchEvent(copy); });
  assert.equal(copy.defaultPrevented, false);
  await click(button('Back'));
  assert.equal(document.activeElement === storyRow(), true);
  assert.equal(host.querySelector<HTMLInputElement>('input[aria-label="Search spreadsheets"]')?.value, 'Onboarding');
  assert.equal(workbookOpen.mock.calls.length, 1);
  assert.deepEqual([workbookLibraryAction, workbookImport, workbookCopyMapping, workbookSave, workbookClone].map(call => call.mock.calls.length), [0, 0, 0, 0, 0]);
});

it('returns to a nearby row when the opened spreadsheet leaves the library', async () => {
  wiring.catalog = [make('roster', 'Roster.xlsx', { pinned: true }), make('keys', 'Keys.xlsx')];
  await render();
  await click(host.querySelector('li[aria-label="Roster.xlsx"]'));
  assert.equal(document.activeElement === button('Back'), true);
  wiring.catalog = [make('keys', 'Keys.xlsx')];
  await render();
  assert.equal(host.querySelector('li[aria-label="Roster.xlsx"]') === null, true);
  assert.equal(document.activeElement === host.querySelector('li[aria-label="Keys.xlsx"]'), true);
});

it('keeps the tag filter after opening a matching row and returning', async () => {
  wiring.live = true;
  const { client } = sheetsStoryServer();
  await render(client);
  await readyLibrary();
  await click(host.querySelector('button[aria-label="Filter by tag"]'));
  await click([...document.body.querySelectorAll('[role="menuitemcheckbox"]')].find(node => node.textContent?.trim() === 'Onboarding'));
  await click(host.querySelector('button[aria-label="Filter by tag"]'));
  await vi.waitFor(() => assert.ok(storyRow()));
  assert.equal(host.querySelector('button[aria-label="Filter by tag"]')?.textContent, 'Onboarding');
  await enterRow();
  await readyPreview();
  await click(button('Back'));
  assert.equal(document.activeElement === storyRow(), true);
  assert.ok(host.querySelector('button[aria-label="Filter by tag"]'));
  assert.equal(host.querySelector('li[aria-label="Imported contacts.xlsx"]') === null, true);
});

it.each([
  ['fails', () => Promise.reject(new DashboardClientError({ kind: 'http', status: 503, message: 'synthetic catalog failure' }))],
  ['is still pending', () => new Promise<never>(() => {})],
] as const)('requests one file picker from installed Import while the catalog read %s', async (state, workbookCatalog) => {
  wiring.live = true;
  const { client } = sheetsStoryServer();
  const picker = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => undefined);
  try {
    await render({ ...client, workbookCatalog });
    if (state === 'fails') await vi.waitFor(() => assert.match(host.textContent ?? '', /Couldn't load spreadsheets\./u));
    await click(button('Import'));
    await click([...document.body.querySelectorAll('[role="menuitem"]')].find(node => node.textContent?.startsWith('From this computer')));
    assert.equal(picker.mock.calls.length, 1);
  } finally { picker.mockRestore(); }
});

it.each([{ catalogRefreshing: true }, { catalogError: 'down' }])('copies an installed mapping while the catalog reports %o', async state => {
  wiring.adapter.snapshot = vi.fn(() => ({ catalog: wiring.catalog, pendingLibraries: [], ...state }));
  wiring.adapter.copyMapping = vi.fn(async () => ({ state: 'confirmed' }));
  const sheet = (id: string) => ({ id, name: id, width: 1, hidden: [], headerRow: 1, rows: [{ id: `${id}-h`, cells: [{ value: 'Email' }] }],
    columnBindings: [{ id: `${id}-email`, sourceColumn: 0, sourceHeader: 'Email', fieldId: 'email', basis: 'manual' as const }] });
  wiring.draft = { document: { name: 'Roster.xlsx', themes: [], hasFormulas: false, sheets: [sheet('a'), sheet('b')] } };
  await render();
  await click(host.querySelector('li[aria-label="Roster.xlsx"]'));
  await click(button('Use for all 2 worksheets'));
  await vi.waitFor(() => assert.deepEqual(wiring.adapter.copyMapping.mock.calls, [['roster', 'a']]));
});
