// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, it, vi } from 'vitest';
import { WorkbookLibraryEntrySchema } from '../../../../../src/models/dashboard/workbook-library.js';
import { ToastProvider, TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';
import type { DashboardClient } from '../../../../../src/dashboard/client/index.js';
import { DashboardClientError } from '../../../../../src/dashboard/client/errors.js';
import { DashboardClientProvider } from '../../../../../src/dashboard/state/client-context.js';
import { sheetsStoryServer } from '../../../../support/fixtures/dashboard/spreadsheets-story-fixtures.js';

const wiring = vi.hoisted(() => ({ actual: false, adapter: {} as Record<string, ReturnType<typeof vi.fn>>, catalog: [] as unknown[], pending: [] as string[] }));
const LINK = 'https://relay-audit-fixture-six-1.sharepoint.com/sites/hr/roster.xlsx';
const make = (libraryId: string, name: string, options: { pinned?: boolean; linked?: boolean; sync?: unknown } = {}) => WorkbookLibraryEntrySchema.parse({ libraryId, version: 2, name, updatedAt: '2026-11-02T00:00:00Z', rowCount: 1, ...(options.sync ? { sync: options.sync } : {}),
  worksheets: [{ id: 'people', name: 'People' }], metadata: { typeId: 't', sharePoint: options.linked ? { url: LINK, verifiedAt: '2026-11-01T00:00:00Z' } : null },
  type: { id: 't', name: 'Roster', keyFieldId: 'email', fields: ['email'], defaultWorkbookId: 'roster' },
  state: { libraryId, revision: 1, removed: false, origin: { kind: 'local' }, pinned: options.pinned ?? false, tags: [] } });
vi.mock('../../../../../src/dashboard/state/spreadsheet-wiring-adapter.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../../../src/dashboard/state/spreadsheet-wiring-adapter.js')>();
  return { useSpreadsheetWiringAdapter: (...args: Parameters<typeof actual.useSpreadsheetWiringAdapter>) => wiring.actual
    ? actual.useSpreadsheetWiringAdapter(...args)
    : ({ adapter: wiring.adapter, catalog: wiring.catalog, compatibility: undefined, catalogLoading: false,
      catalogError: undefined, openError: undefined, draft: undefined, pendingLibraries: wiring.pending }) };
});
const { SheetsV2 } = await import('../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js');

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
let root: Root | undefined;
let host: HTMLElement;
beforeEach(() => {
  wiring.actual = false;
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  wiring.adapter = { changeLibrary: vi.fn(async () => ({ state: 'confirmed' })), cloneLibrary: vi.fn(async () => ({ state: 'confirmed' })), importSharePoint: vi.fn(async () => ({ state: 'confirmed' })) };
  wiring.adapter.refreshCatalog = vi.fn(async () => ({ state: 'ready', catalog: wiring.catalog }));
  wiring.pending = [];
  wiring.adapter.snapshot = vi.fn(() => ({ catalog: wiring.catalog, pendingLibraries: wiring.pending }));
  wiring.catalog = [make('roster', 'Roster.xlsx', { pinned: true, linked: true }), make('keys', 'Keys.xlsx')];
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; host.remove(); document.body.innerHTML = ''; vi.unstubAllGlobals(); });
const render = (client?: DashboardClient) => act(async () => {
  const view = createElement(ToastProvider, null, createElement(TooltipProvider, null, createElement(SheetsV2)));
  root?.render(client ? createElement(DashboardClientProvider, { client, children: view }) : view);
});
const click = (element: Element | null | undefined) => { assert.ok(element); return act(async () => { (element as HTMLElement).click(); }); };
const byText = (selector: string, text: string) => [...document.body.querySelectorAll(selector)].find(node => node.textContent?.trim() === text);
const openMenu = (sheet: string) => click(host.querySelector(`button[aria-label="Actions for ${sheet}"]`));
const items = () => [...document.body.querySelectorAll('[role="menuitem"]')].map(node => node.textContent?.trim());
const type = (input: Element | null | undefined, value: string) => act(async () => {
  assert.ok(input);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true }));
});

it('lists the row menu with Pin or Unpin first and no tag items', async () => {
  await render();
  await openMenu('Roster.xlsx');
  assert.deepEqual(items(), ['Unpin', 'Sync now', 'Change SharePoint link…', 'Clone', 'Rename', 'Delete']);
  await click(byText('[role="menuitem"]', 'Clone'));
  await click(byText('button', 'Cancel'));
  await openMenu('Keys.xlsx');
  assert.deepEqual(items(), ['Pin', 'Link to SharePoint…', 'Clone', 'Rename', 'Delete']);
});

it('opens spreadsheets from the library without offering named versions', async () => {
  await render();
  assert.ok(host.querySelector('button[aria-label^="Versions"]') === null);
  assert.ok(byText('.sv2-head > div', 'Version') === undefined);
  await click(host.querySelector('li[aria-label="Keys.xlsx"]'));
  assert.ok(host.querySelector('button[aria-label^="Versions"]') === null);
  await openMenu('Keys.xlsx');
  assert.deepEqual(items(), ['Pin', 'Link to SharePoint…', 'Clone', 'Rename', 'Delete']);
});

it('shows each served sync state under the SharePoint link and offers Retry sync only after a failure', async () => {
  const sync = (value: object) => ({ state: 'idle', ...value });
  wiring.catalog = [
    make('ok', 'Ok.xlsx', { linked: true, sync: sync({ lastFinishedAt: '2026-11-02T10:05:00Z', lastResult: 'ok' }) }),
    make('run', 'Run.xlsx', { linked: true, sync: { state: 'running' } }),
    make('bad', 'Bad.xlsx', { linked: true, sync: sync({ lastFinishedAt: '2026-11-02T10:05:00Z', lastResult: 'failed', lastFailureCode: 'WORKBOOK_VERSION_CONFLICT' }) }),
    make('odd', 'Odd.xlsx', { linked: true, sync: sync({ lastFinishedAt: '2026-11-02T10:05:00Z', lastResult: 'failed', lastFailureCode: 'WORKBOOK_STORAGE_CORRUPT' }) }),
    make('new', 'New.xlsx', { linked: true, sync: sync({}) }),
    make('local', 'Local.xlsx'),
  ];
  await render();
  const status = (name: string) => host.querySelector(`li[aria-label="${name}"] [data-sync]`)?.textContent?.trim();
  assert.match(status('Ok.xlsx') ?? '', /^Synced Nov 2/u);
  assert.equal(status('Run.xlsx'), 'Syncing…');
  assert.equal(status('Bad.xlsx'), 'Sync failed');
  const why = async (name: string) => {
    await act(async () => { host.querySelector<HTMLElement>(`li[aria-label="${name}"] [data-sync]`)?.focus(); });
    await act(async () => { await new Promise(done => setTimeout(done, 700)); });
    return document.body.querySelector('[role="tooltip"]')?.textContent ?? '';
  };
  assert.match(await why('Bad.xlsx'), /^The saved workbook changed\. Load its current version before saving\. \(Nov 2/u);
  assert.match(await why('Odd.xlsx'), /^Sync did not finish\. Start Sync again\. \(Nov 2/u);
  assert.doesNotMatch(host.textContent ?? '', /WORKBOOK_/u);
  assert.equal(status('New.xlsx'), 'Not synced yet');
  assert.equal(status('Local.xlsx'), undefined);
  await openMenu('Bad.xlsx');
  assert.deepEqual(items().slice(1, 2), ['Retry sync']);
  await click(byText('[role="menuitem"]', 'Retry sync'));
  assert.deepEqual(wiring.adapter.changeLibrary?.mock.calls.at(-1)?.[1], { kind: 'sync' });
  await openMenu('Run.xlsx');
  assert.deepEqual(items().slice(1, 2), ['Syncing…']);
});

it('asks for a name on Clone and sends the clone write', async () => {
  await render();
  await openMenu('Keys.xlsx'); await click(byText('[role="menuitem"]', 'Clone'));
  const name = document.body.querySelector<HTMLInputElement>('input[aria-label="Name"]'); assert.ok(name);
  assert.equal(name.value, 'Keys.xlsx copy');
  await type(name, '  Keys 2  '); await click(byText('button', 'Clone'));
  assert.deepEqual(wiring.adapter.cloneLibrary?.mock.calls.at(-1), ['keys', { name: 'Keys 2' }]);
});

it('keeps the Clone dialog open and says why when the name is refused', async () => {
  wiring.adapter.cloneLibrary = vi.fn(async () => ({ state: 'refused', message: 'A spreadsheet named Keys 2 already exists.' }));
  await render();
  await openMenu('Keys.xlsx'); await click(byText('[role="menuitem"]', 'Clone'));
  await click(byText('button', 'Clone'));
  assert.match(document.body.textContent ?? '', /already exists/u);
});

it('offers From this computer and SharePoint link from the Import menu, with no import dialog', async () => {
  await render();
  await click(byText('button', 'Import'));
  assert.ok(!document.body.querySelector('[role="dialog"]'));
  assert.deepEqual(items(), ['From this computer.xlsx or .csv', 'SharePoint linkStays in sync']);
});

it('sends a SharePoint import with the link and name', async () => {
  await render();
  await click(byText('button', 'Import'));
  await click(document.body.querySelectorAll('[role="menuitem"]')[1]);
  assert.equal((byText('button', 'Add') as HTMLButtonElement).disabled, true);
  await type(document.body.querySelector('input[aria-label="Workbook link"]'), LINK);
  await type(document.body.querySelector('input[aria-label="Name"]'), 'Roster 2');
  await click(byText('button', 'Add'));
  assert.deepEqual(wiring.adapter.importSharePoint?.mock.calls.at(-1), [{ source: 'sharepoint', url: LINK, name: 'Roster 2' }]);
});

async function openSharePointImport() {
  await click(byText('button', 'Import'));
  await click(byText('[role="menuitem"]', 'SharePoint linkStays in sync'));
}

async function preservesNewSharePointImport(outcome: 'confirmed' | 'refused' | 'rejected') {
  const first = Promise.withResolvers<{ state: string; message?: string }>();
  const second = Promise.withResolvers<{ state: string }>();
  const importSharePoint = wiring.adapter.importSharePoint;
  assert.ok(importSharePoint);
  importSharePoint.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const input = (label: string) => document.body.querySelector<HTMLInputElement>(`[role="dialog"] input[aria-label="${label}"]`);
  const secondLink = LINK.replace('roster.xlsx', 'other.xlsx');
  const add = () => document.body.querySelector<HTMLButtonElement>('[role="dialog"] button[data-variant="primary"]');

  await render();
  await openSharePointImport();
  await type(input('Workbook link'), LINK);
  await type(input('Name'), 'First workbook');
  await click(byText('button', 'Add'));
  await click(byText('button', 'Cancel'));
  await openSharePointImport();
  await type(input('Workbook link'), secondLink);
  await type(input('Name'), 'Second workbook');
  await click(byText('button', 'Add'));
  assert.deepEqual(importSharePoint.mock.calls, [
    [{ source: 'sharepoint', url: LINK, name: 'First workbook' }],
    [{ source: 'sharepoint', url: secondLink, name: 'Second workbook' }],
  ]);

  await act(async () => {
    if (outcome === 'rejected') first.reject(new Error('Earlier import rejected'));
    else first.resolve({ state: outcome, message: 'Earlier import refused' });
  });
  assert.equal(input('Workbook link')?.value, secondLink);
  assert.equal(input('Name')?.value, 'Second workbook');
  assert.equal(add()?.disabled, true);
  assert.doesNotMatch(document.body.textContent ?? '', /Added First workbook|Couldn't add the spreadsheet|Earlier import/u);
  await act(async () => { second.resolve({ state: 'confirmed' }); });
  assert.equal(input('Workbook link') === null, true);
  assert.match(document.body.textContent ?? '', /Added Second workbook/u);
}

it.each(['confirmed', 'refused'] as const)('keeps a newer SharePoint import independent when a dismissed import settles as %s', preservesNewSharePointImport);

it('isolates a rejected SharePoint import promise after its dialog is dismissed', async () => {
  await preservesNewSharePointImport('rejected');
});

const deleteKeys = async () => {
  await openMenu('Keys.xlsx');
  await click(byText('[role="menuitem"]', 'Delete'));
  await click(byText('button', 'Delete spreadsheet'));
};

it('says an uncertain change is not confirmed, not that it failed', async () => {
  wiring.adapter.changeLibrary = vi.fn(async () => ({ state: 'uncertain', message: 'Library change not confirmed.' }));
  wiring.adapter.settleLibrary = vi.fn(async () => ({ state: 'uncertain', message: 'Library change not confirmed.' }));
  await render();
  await deleteKeys();
  assert.deepEqual(wiring.adapter.changeLibrary?.mock.calls.map(call => call[1] as unknown), [{ kind: 'remove' }]);
  assert.deepEqual(wiring.adapter.settleLibrary?.mock.calls, [['keys']]);
  const text = document.body.textContent ?? '';
  assert.match(text, /Not confirmed yet/u); assert.doesNotMatch(text, /Couldn't save the change/u);
});

it('checks an uncertain change by itself and stays quiet once it is confirmed', async () => {
  wiring.adapter.changeLibrary = vi.fn(async () => ({ state: 'uncertain', message: 'Library change not confirmed.' }));
  wiring.adapter.settleLibrary = vi.fn(async () => ({ state: 'confirmed' }));
  await render();
  await deleteKeys();
  assert.deepEqual(wiring.adapter.settleLibrary?.mock.calls, [['keys']]);
  assert.doesNotMatch(document.body.textContent ?? '', /confirmed/u);
});

it('shows no pending line or Check result on the list or the opened spreadsheet', async () => {
  wiring.pending = ['keys'];
  await render();
  assert.doesNotMatch(host.textContent ?? '', /confirmed yet|Check result/u);
  await click(host.querySelector('li[aria-label="Keys.xlsx"]'));
  assert.doesNotMatch(host.textContent ?? '', /confirmed yet|Check result/u);
});

it('settles an earlier unconfirmed change before sending the next one', async () => {
  wiring.pending = ['keys'];
  wiring.adapter.settleLibrary = vi.fn(async () => { wiring.pending = []; return { state: 'confirmed' }; });
  await render();
  await click(host.querySelector('button[aria-label="Pin Keys.xlsx"]'));
  assert.deepEqual(wiring.adapter.settleLibrary?.mock.calls, [['keys']]);
  assert.deepEqual(wiring.adapter.changeLibrary?.mock.calls.map(call => call[1] as unknown), [{ kind: 'pin' }]);
});

const STALE_CATALOG = [{ catalogLoading: true }, { catalogRefreshing: true }, { catalogError: 'down' }];
const UNAVAILABLE = /Changes are unavailable\. Try again when the library is ready\./u;
const catalogState = (state: object) => {
  wiring.adapter.snapshot = vi.fn(() => ({ catalog: wiring.catalog, pendingLibraries: wiring.pending, ...state }));
};
const dialogText = () => document.body.querySelector('[role="dialog"]')?.textContent ?? '';

it.each(STALE_CATALOG)('refuses a pin visibly but keeps SharePoint import while the installed catalog reports %o', async state => {
  catalogState(state);
  await render();
  await click(host.querySelector('button[aria-label="Pin Keys.xlsx"]'));
  assert.match(document.body.textContent ?? '', /Couldn't save the change/u);
  assert.match(document.body.textContent ?? '', UNAVAILABLE);
  assert.equal(wiring.adapter.changeLibrary?.mock.calls.length, 0);
  await click(byText('button', 'Import'));
  await click(byText('[role="menuitem"]', 'SharePoint linkStays in sync'));
  await type(document.body.querySelector('input[aria-label="Workbook link"]'), LINK);
  await type(document.body.querySelector('input[aria-label="Name"]'), 'Roster 2');
  await click(byText('button', 'Add'));
  assert.deepEqual(wiring.adapter.importSharePoint?.mock.calls, [[{ source: 'sharepoint', url: LINK, name: 'Roster 2' }]]);
});

it.each(STALE_CATALOG)('keeps Rename open with the typed name and sends it only once the catalog is fresh after %o', async state => {
  catalogState(state);
  await render();
  await openMenu('Keys.xlsx');
  await click(byText('[role="menuitem"]', 'Rename'));
  await type(document.body.querySelector('input[aria-label="Name"]'), 'Keys renamed');
  await click(byText('button', 'Rename'));
  assert.match(dialogText(), UNAVAILABLE);
  assert.equal(document.body.querySelector<HTMLInputElement>('input[aria-label="Name"]')?.value, 'Keys renamed');
  assert.equal(wiring.adapter.changeLibrary?.mock.calls.length, 0);
  catalogState({});
  await click(byText('button', 'Rename'));
  assert.deepEqual(wiring.adapter.changeLibrary?.mock.calls.map(call => call[1] as unknown), [{ kind: 'rename', name: 'Keys renamed' }]);
  assert.equal(document.body.querySelector('[role="dialog"]') === null, true);
});

it.each(STALE_CATALOG)('keeps Link and Delete open with a refusal and sends nothing while the installed catalog reports %o', async state => {
  catalogState(state);
  await render();
  await openMenu('Keys.xlsx');
  await click(byText('[role="menuitem"]', 'Link to SharePoint…'));
  await type(document.body.querySelector('input[aria-label="Workbook link"]'), LINK);
  await click(byText('button', 'Link'));
  assert.match(dialogText(), UNAVAILABLE);
  assert.equal(document.body.querySelector<HTMLInputElement>('input[aria-label="Workbook link"]')?.value, LINK);
  await click(byText('button', 'Cancel'));
  await openMenu('Keys.xlsx');
  await click(byText('[role="menuitem"]', 'Delete'));
  await click(byText('button', 'Delete spreadsheet'));
  assert.match(document.body.querySelector('[role="alertdialog"], [role="dialog"]')?.textContent ?? '', UNAVAILABLE);
  assert.ok(host.querySelector('li[aria-label="Keys.xlsx"]'));
  assert.equal(wiring.adapter.changeLibrary?.mock.calls.length, 0);
});

it.each(STALE_CATALOG)('refuses a tag change visibly without showing or sending it while the installed catalog reports %o', async state => {
  catalogState(state);
  await render();
  await click(host.querySelector('button[aria-label="Add a tag to Keys.xlsx"]'));
  await type(document.body.querySelector('input[aria-label="Find or create a tag"]'), 'HR');
  await click(byText('[role="menuitem"]', 'Create “HR”'));
  assert.match(document.body.textContent ?? '', /Couldn't save the tags/u);
  assert.match(document.body.textContent ?? '', UNAVAILABLE);
  assert.doesNotMatch(host.querySelector('li[aria-label="Keys.xlsx"]')?.textContent ?? '', /HR/u);
  assert.equal(wiring.adapter.changeLibrary?.mock.calls.length, 0);
});

it('restores the list scroll and the opened row focus when Back is chosen while the spreadsheet is still opening', async () => {
  wiring.adapter.draft = vi.fn(() => undefined);
  wiring.adapter.close = vi.fn(() => true);
  Object.defineProperty(host, 'scrollTop', { configurable: true, writable: true, value: 240 });
  await render();
  await click(host.querySelector('li[aria-label="Keys.xlsx"]'));
  assert.ok(host.querySelector('[role="status"][aria-busy="true"][aria-label="Opening Keys.xlsx"]'));
  assert.equal(host.scrollTop, 0);
  assert.equal(document.activeElement === byText('button', 'Back'), true);
  await click(byText('button', 'Back'));
  await vi.waitFor(() => assert.equal(document.activeElement === host.querySelector('li[aria-label="Keys.xlsx"]'), true));
  assert.equal(host.scrollTop, 240);
  assert.deepEqual(wiring.adapter.close.mock.calls, [['keys']]);
});

async function pressEnter(target: Element | null | undefined, repeat = false) {
  assert.ok(target);
  const event = new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true });
  await act(async () => { target.dispatchEvent(event); });
  return event.defaultPrevented;
}

it('ignores held Enter on Back and on the restored row while accepting a new press', async () => {
  wiring.actual = true;
  const { client } = sheetsStoryServer();
  await render(client);
  const row = () => host.querySelector<HTMLElement>('li[aria-label="Onboarding list.xlsx"]');
  await vi.waitFor(() => assert.ok(row()));
  row()?.focus();
  assert.equal(await pressEnter(row()), true);
  await vi.waitFor(() => assert.ok(host.querySelector('section[aria-label="Preview"]')));
  const back = byText('button', 'Back');
  assert.equal(document.activeElement === back, true);
  assert.equal(await pressEnter(back, true), true);
  assert.equal(document.activeElement === back, true);
  assert.equal(await pressEnter(back), false);
  await click(back);
  assert.equal(document.activeElement === row(), true);
  assert.equal(await pressEnter(row(), true), true);
  assert.equal(document.activeElement === row(), true);
  assert.equal(await pressEnter(row()), true);
  assert.equal(document.activeElement === byText('button', 'Back'), true);
});

it.each(['keyboard', 'pointer'])('ignores held Enter on focused open Retry and accepts a later %s retry', async activation => {
  wiring.actual = true;
  const { client } = sheetsStoryServer();
  const served = { ...client };
  const failure = new DashboardClientError({ kind: 'http', status: 503, message: 'Synthetic open failure' });
  const workbookOpen = vi.spyOn(served, 'workbookOpen').mockRejectedValueOnce(failure);
  await render(served);
  const row = () => host.querySelector<HTMLElement>('li[aria-label="Onboarding list.xlsx"]');
  await vi.waitFor(() => assert.ok(row()));
  row()?.focus();
  assert.equal(await pressEnter(row()), true);
  const retry = () => byText('[role="alert"] button', 'Retry');
  await vi.waitFor(() => assert.ok(retry()));
  assert.equal(document.activeElement === retry(), true);
  assert.equal(await pressEnter(retry(), true), true);
  assert.equal(document.activeElement === retry(), true);
  assert.equal(workbookOpen.mock.calls.length, 1);
  if (activation === 'keyboard') assert.equal(await pressEnter(retry()), false);
  await click(retry());
  await vi.waitFor(() => assert.ok(host.querySelector('section[aria-label="Preview"]')));
  assert.equal(workbookOpen.mock.calls.length, 2);
});

function librarySection() {
  const section = host.querySelector<HTMLElement>('section[aria-label="Spreadsheets"]');
  assert.ok(section);
  return section;
}

it('keeps focus on the library background when the catalog renders again', async () => {
  await render();
  const row = host.querySelector<HTMLElement>('li[aria-label="Keys.xlsx"]');
  assert.ok(row);
  row.focus();
  const section = librarySection();
  section.focus();
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');
  try {
    wiring.catalog = [make('keys', 'Renamed.xlsx')];
    await render();
    assert.ok(host.querySelector('li[aria-label="Renamed.xlsx"]'));
    assert.equal(document.activeElement === section, true);
    assert.equal(focus.mock.calls.length, 0);
  } finally {
    focus.mockRestore();
  }
});

it.each([true, false])('reconciles setup after a failed readback and repeated Back (committed: %s)', async committed => {
  wiring.actual = true;
  const { client } = sheetsStoryServer({ seed: 'few' });
  const proof = vi.fn<DashboardClient['workbookSaveState']>().mockResolvedValue({ libraryId: 'plain', version: 1, createdAt: (await client.workbookOpen('plain')).createdAt, hasQueuedOperation: false });
  const served = { ...client, workbookSaveState: proof };
  const open = vi.spyOn(served, 'workbookOpen').mockImplementation(async id => {
    const original = await client.workbookOpen(id);
    return { ...original, workbook: { ...original.workbook, sheets: original.workbook.sheets.map(sheet => ({ ...sheet, columnBindings: undefined })) } };
  });
  const save = vi.spyOn(served, 'workbookSave').mockImplementationOnce(async (...args) => {
    if (committed) {
      await client.workbookSave(...args);
      open.mockImplementation(id => client.workbookOpen(id));
    }
    open.mockRejectedValueOnce(new Error('Readback unavailable'));
    throw committed ? new Error('Save reply lost') : new DashboardClientError({ kind: 'http', status: 500, code: 'WORKBOOK_STORAGE_FAILED', message: 'Save finished before admission.' });
  });
  await render(served);
  const row = () => host.querySelector('li[aria-label="Onboarding list.xlsx"]');
  const button = (name: string) => byText('button', name);
  await vi.waitFor(() => assert.ok(row()));
  await click(row());
  await click(button('Set up column mapping'));
  const reload = () => button('Reload saved columns');
  await vi.waitFor(() => assert.ok(reload()));
  assert.equal(button('Set up column mapping'), undefined);
  await click(button('Back')); await click(button('Back'));
  assert.ok(reload());
  assert.doesNotMatch(document.body.textContent ?? '', /Back again to discard/u);
  assert.equal(open.mock.calls.length, 2);
  await click(reload());
  assert.match(document.body.textContent ?? '', committed ? /Column save confirmed/u : /The earlier save remains unconfirmed/u);
  assert.equal(save.mock.calls.length, 1);
  assert.deepEqual(proof.mock.calls, committed ? [] : [['plain']]);
  await click(button('Back'));
  await click(row());
  await vi.waitFor(() => assert.ok(host.querySelector('section[aria-label="Preview"]')));
  assert.equal(reload(), undefined);
  assert.equal(Boolean(button('Set up column mapping')), !committed);
  assert.equal(open.mock.calls.length, 4);
});
it('keeps a small grid selection and background focus after a pending mapping save confirms', async () => {
  wiring.actual = true;
  const { client } = sheetsStoryServer({ seed: 'few' });
  const served = { ...client };
  const pending = Promise.withResolvers<void>();
  const save = vi.spyOn(served, 'workbookSave').mockImplementationOnce(async (...args) => {
    await pending.promise;
    return client.workbookSave(...args);
  });
  const catalog = vi.spyOn(served, 'workbookCatalog');
  await render(served);
  const row = () => host.querySelector('li[aria-label="Onboarding list.xlsx"]');
  await vi.waitFor(() => assert.ok(row()));
  await click(row());
  const field = () => host.querySelector('button[aria-label="Employee ID column, Employee ID"]');
  await vi.waitFor(() => assert.ok(field()));
  await click(field());
  await click(byText('[role="menuitemradio"]', 'None'));
  await vi.waitFor(() => assert.equal(save.mock.calls.length, 1));
  const cell = host.querySelector('section[aria-label="Preview"] tbody td:nth-child(2)');
  const viewport = host.querySelector<HTMLElement>('[role="region"][aria-label="Worksheet cells"]');
  assert.ok(cell && viewport);
  assert.equal(viewport.tabIndex, 0);
  const section = librarySection();
  await act(async () => {
    cell.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    window.dispatchEvent(new MouseEvent('mouseup'));
  });
  assert.equal(document.activeElement, viewport);
  await act(async () => { section.focus(); });
  assert.equal(document.activeElement, section);
  assert.equal(cell.getAttribute('data-selected'), 'true');
  const reads = catalog.mock.calls.length;
  await act(async () => { pending.resolve(); });
  await vi.waitFor(() => assert.ok(catalog.mock.calls.length > reads));
  assert.equal(document.activeElement === section, true);
  assert.equal(cell.getAttribute('data-selected'), 'true');
});

it('preserves background focus through open failures and discards a retry that settles after Back', async () => {
  wiring.actual = true;
  const { client } = sheetsStoryServer({ seed: 'few' });
  const served = { ...client };
  const first = Promise.withResolvers<Awaited<ReturnType<typeof client.workbookOpen>>>();
  const late = Promise.withResolvers<Awaited<ReturnType<typeof client.workbookOpen>>>();
  const fail = new DashboardClientError({ kind: 'http', status: 503, message: 'Synthetic open failure' });
  const open = vi.spyOn(served, 'workbookOpen').mockReturnValueOnce(first.promise).mockRejectedValueOnce(fail).mockReturnValueOnce(late.promise);
  await render(served);
  const row = () => host.querySelector('li[aria-label="Onboarding list.xlsx"]');
  const retry = () => byText('[role="alert"] button', 'Retry');
  await vi.waitFor(() => assert.ok(row()));
  await click(row());
  const section = librarySection();
  section.focus();
  await act(async () => {
    first.reject(fail);
  });
  await vi.waitFor(() => assert.ok(retry()));
  assert.equal(document.activeElement === section, true);
  await click(retry());
  await vi.waitFor(() => assert.equal(document.activeElement === retry(), true));
  section.focus();
  await render(served);
  assert.equal(document.activeElement === section, true);
  await click(retry());
  assert.equal(document.activeElement === byText('button', 'Back'), true);
  await click(byText('button', 'Back'));
  assert.equal(document.activeElement === row(), true);
  const saved = await client.workbookOpen('plain');
  await act(async () => {
    late.resolve(saved);
  });
  assert.equal(open.mock.calls.length, 3);
  assert.equal(document.activeElement === row(), true);
  assert.equal(host.querySelector('[aria-label="Preview"]') === null, true);
});

it('retains the installed search and pinned menu through a failed post-write refresh and requires fresh authority', async () => {
  wiring.actual = true;
  const { client, actions } = sheetsStoryServer();
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof client.workbookCatalog>>>();
  const served = { ...client };
  const catalog = vi.spyOn(served, 'workbookCatalog');
  let receipt: Awaited<ReturnType<DashboardClient['workbookLibraryAction']>> | undefined;
  vi.spyOn(served, 'workbookLibraryAction').mockImplementation(async (...args) => {
    receipt = await client.workbookLibraryAction(...args);
    return receipt;
  });
  const status = vi.spyOn(served, 'workbookLibraryActionStatus').mockImplementation(async (id, operationId) =>
    receipt?.libraryId === id && receipt.action.operationId === operationId
      ? { state: 'recorded', record: receipt }
      : client.workbookLibraryActionStatus(id, operationId));
  const pin = () => host.querySelector('button[aria-label="Unpin Department roster.xlsx"]');
  const search = () => host.querySelector<HTMLInputElement>('input[aria-label="Search spreadsheets"]');
  await render(served);
  await vi.waitFor(() => assert.ok(pin()));
  const originalSearch = search();
  await type(originalSearch, 'Department');
  catalog.mockImplementation(() => pending.promise);
  await click(pin());
  assert.deepEqual(actions.map(action => action.change), [{ kind: 'unpin' }]);
  await openMenu('Department roster.xlsx');
  await act(async () => { pending.reject(new DashboardClientError({ kind: 'http', status: 503, message: 'synthetic catalog failure' })); });
  await vi.waitFor(() => {
    assert.match(host.textContent ?? '', /Couldn't load spreadsheets\./u);
    assert.match(document.body.textContent ?? '', /Not confirmed yet/u);
    assert.equal(status.mock.calls.length, 1);
  });
  assert.equal(search() === originalSearch, true);
  assert.equal(search()?.value, 'Department');
  assert.ok(pin());
  assert.equal(host.querySelector('li[aria-label="Imported contacts.xlsx"]') === null, true);
  assert.ok(items().includes('Unpin'));
  await click(byText('[role="menuitem"]', 'Rename'));
  await type(document.body.querySelector('input[aria-label="Name"]'), 'Draft rename');
  await click(byText('button', 'Rename'));
  assert.match(dialogText(), UNAVAILABLE);
  assert.equal(document.body.querySelector<HTMLInputElement>('input[aria-label="Name"]')?.value, 'Draft rename');
  await click(byText('button', 'Cancel'));
  await click(pin());
  assert.deepEqual(actions.map(action => action.change), [{ kind: 'unpin' }]);
  const picker = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => undefined);
  try {
    await click(byText('button', 'Import'));
    await click(byText('[role="menuitem"]', 'From this computer.xlsx or .csv'));
    assert.equal(picker.mock.calls.length, 1);
  } finally { picker.mockRestore(); }
  catalog.mockImplementation(() => client.workbookCatalog());
  await click(byText('button', 'Retry'));
  await vi.waitFor(() => assert.ok(host.querySelector('button[aria-label="Pin Department roster.xlsx"]')));
  assert.equal(search()?.value, 'Department');
  assert.equal(actions.length, 1);
});

it.each([true, false])('preserves the newer rename value when the earlier rename confirms (reopened: %s)', async reopened => {
  wiring.actual = true;
  const { client, actions } = sheetsStoryServer();
  const pending = Promise.withResolvers<void>();
  const served = { ...client, workbookLibraryAction: async (...args: Parameters<DashboardClient['workbookLibraryAction']>) => {
    const receipt = await client.workbookLibraryAction(...args);
    await pending.promise;
    return receipt;
  } };
  const name = () => document.body.querySelector<HTMLInputElement>('input[aria-label="Name"]');
  await render(served);
  await vi.waitFor(() => assert.ok(host.querySelector('li[aria-label="Onboarding list.xlsx"]')));
  await openMenu('Onboarding list.xlsx');
  await click(byText('[role="menuitem"]', 'Rename'));
  await type(name(), 'First name');
  await click(byText('button', 'Rename'));
  assert.deepEqual(actions.map(action => action.change), [{ kind: 'rename', name: 'First name' }]);
  if (reopened) {
    await click(byText('button', 'Cancel'));
    await openMenu('Onboarding list.xlsx');
    await click(byText('[role="menuitem"]', 'Rename'));
  }
  await type(name(), 'Second name');
  await act(async () => { pending.resolve(); });
  await vi.waitFor(() => assert.ok(host.querySelector('li[aria-label="First name"]')));
  assert.equal(name()?.value, 'Second name');
  assert.equal(actions.length, 1);
  await click(byText('button', 'Rename'));
  assert.deepEqual(actions.map(action => action.change), [{ kind: 'rename', name: 'First name' }, { kind: 'rename', name: 'Second name' }]);
  assert.equal(document.body.querySelector('[role="dialog"]') === null, true);
});
