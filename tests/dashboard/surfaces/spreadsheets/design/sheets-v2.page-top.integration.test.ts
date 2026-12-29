// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, it, vi } from 'vitest';
import { ToastProvider, TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';
import type { DashboardClient } from '../../../../../src/dashboard/client/index.js';
import { DashboardClientError } from '../../../../../src/dashboard/client/errors.js';
import { DashboardAccessContext } from '../../../../../src/dashboard/state/client-context-model.js';
import { DashboardClientProvider } from '../../../../../src/dashboard/state/client-context.js';
import { createServedClock, ServedClockContext } from '../../../../../src/dashboard/state/served-clock.js';
import { ViewNavigationContext, type ViewRoute } from '../../../../../src/dashboard/app/navigation/view-route-model.js';
import { ERROR_CATALOG, type ErrorCatalogCode } from '../../../../../src/models/failures/error-catalog.js';
import type { EditableWorkbook } from '../../../../../src/rules/spreadsheets/workbook-io.js';
import { sheetsStoryServer } from '../../../../support/fixtures/dashboard/spreadsheets-story-fixtures.js';

const picked = vi.hoisted((): { workbook?: EditableWorkbook } => ({}));
const DRAFT: EditableWorkbook = { name: 'file', themes: [], hasFormulas: false, sheets: [{ id: 'people', name: 'People', width: 1, hidden: [],
  rows: [{ id: 'h', cells: [{ value: 'Email' }] }, { id: 'r', cells: [{ value: 'avery@example.test' }] }] }] };
vi.mock('../../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-import-client.js', () => ({ importSpreadsheetInWorker: async () => picked.workbook ?? DRAFT }));
const { SheetsV2 } = await import('../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js');

function RouteHost({ children }: { children: ReactNode }) {
  const [route, setRoute] = useState<ViewRoute>({});
  return createElement(ViewNavigationContext.Provider, { value: {
    view: route, start: false, setStart: () => undefined, update: patch => setRoute(current => ({ ...current, ...patch })),
  } }, children);
}

let root: Root | undefined;
let host: HTMLElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  picked.workbook = undefined;
  await act(async () => root?.unmount());
  root = undefined;
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const button = (text: string, within: ParentNode = document.body) =>
  [...within.querySelectorAll<HTMLElement>('button')].find(node => node.textContent?.trim() === text);
const draftName = () => host.querySelector<HTMLInputElement>('input[aria-label="Name"]');
const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]');

async function click(element: HTMLElement | null | undefined) {
  assert.ok(element);
  await act(async () => element.click());
}

async function type(input: HTMLInputElement | null, value: string) {
  assert.ok(input);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function renderLibrary(client: DashboardClient, access: 'installed' | 'sample') {
  const page = createElement(ToastProvider, null, createElement(TooltipProvider, null, createElement(RouteHost, null, createElement(SheetsV2))));
  await act(async () => root?.render(createElement(DashboardClientProvider, { client,
    children: createElement(ServedClockContext.Provider, { value: createServedClock('2026-12-21T20:00:00Z') },
      createElement(DashboardAccessContext.Provider, { value: access }, page)) })));
}

async function openLibrary(access: 'installed' | 'sample' = 'installed') {
  await renderLibrary(sheetsStoryServer().client, access);
  await vi.waitFor(() => assert.ok(host.querySelector('li[aria-label="Onboarding list.xlsx"]')));
}

const fileInput = () => host.querySelector<HTMLInputElement>('input[type="file"]');

async function pickFile(input = fileInput()) {
  assert.ok(input);
  Object.defineProperty(input, 'files', { configurable: true, value: [{ name: 'New hires.csv', size: 90, arrayBuffer: async () => new ArrayBuffer(1) }] });
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
  await vi.waitFor(() => assert.equal(draftName()?.value, 'New hires'));
}

it('keeps a file chosen while an empty library was still loading', async () => {
  const { client } = sheetsStoryServer({ seed: 'none' });
  const loaded = Promise.withResolvers<void>();
  await renderLibrary({ ...client, workbookCatalog: async () => {
    await loaded.promise;
    return client.workbookCatalog();
  } }, 'installed');
  const input = fileInput();
  assert.doesNotMatch(host.textContent ?? '', /No spreadsheets yet/u);
  await act(async () => loaded.resolve());
  await vi.waitFor(() => assert.match(host.textContent ?? '', /No spreadsheets yet/u));
  await pickFile(input);
});

it('hides the search box in an empty library', async () => {
  await renderLibrary(sheetsStoryServer({ seed: 'none' }).client, 'installed');
  await vi.waitFor(() => assert.match(host.textContent ?? '', /No spreadsheets yet/u));
  assert.equal(host.querySelector('input[aria-label="Search spreadsheets"]') === null, true);
});

it.each(['Discard', 'Spreadsheets'])('asks before %s drops an edited import draft', async exit => {
  await openLibrary();
  await pickFile();
  await type(draftName(), 'December hires');
  await act(async () => button(exit, host)?.focus());
  await click(button(exit, host));
  assert.match(dialog()?.textContent ?? '', /Discard this import\?/u);
  await click(button('Cancel', dialog() ?? document.body));
  assert.equal(draftName()?.value, 'December hires');
  await vi.waitFor(() => assert.ok(document.activeElement === button(exit, host)));
  await click(button(exit, host));
  await click(button('Discard import'));
  assert.equal(draftName() === null, true);
  assert.ok(host.querySelector('li[aria-label="Onboarding list.xlsx"]'));
});

it('returns focus to the sole Spreadsheets parent and keeps the edited import when discard is cancelled', async () => {
  await openLibrary();
  await pickFile();
  await type(draftName(), 'December hires');
  const trail = host.querySelector('nav[aria-label="Breadcrumb"]');
  assert.ok(trail);
  assert.equal(trail.querySelectorAll('button').length, 1);
  const parent = button('Spreadsheets', trail);
  assert.ok(parent);
  await act(async () => parent.focus());
  const repeat = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
  await act(async () => { parent.dispatchEvent(repeat); });
  assert.equal(repeat.defaultPrevented, true);
  assert.equal(dialog() === null, true);
  await click(parent);
  const confirmation = dialog();
  assert.ok(confirmation);
  assert.match(confirmation.textContent ?? '', /Discard this import\?/u);
  await click(button('Cancel', confirmation));
  await vi.waitFor(() => assert.equal(document.activeElement === parent, true));
  assert.equal(draftName()?.value, 'December hires');
  assert.equal(trail?.querySelector('[aria-current="page"]')?.textContent, 'December hires');
});

it('discards an unchanged import draft without a question', async () => {
  await openLibrary();
  await pickFile();
  await click(button('Discard', host));
  assert.equal(dialog() === null, true);
  assert.equal(draftName() === null, true);
});

it('shows the title of an open sample spreadsheet with no read-only tag', async () => {
  await openLibrary('sample');
  await click(host.querySelector<HTMLElement>('li[aria-label="Onboarding list.xlsx"]'));
  const heading = host.querySelector('[data-sheet] header');
  assert.match(heading?.textContent ?? '', /^Onboarding list\.xlsx/u);
  assert.doesNotMatch(host.textContent ?? '', /read-only/iu);
});

it('keeps the column names of a read-only spreadsheet behind the count', async () => {
  await openLibrary('sample');
  await click(host.querySelector<HTMLElement>('li[aria-label="Onboarding list.xlsx"]'));
  const columns = () => document.body.querySelector('[role="dialog"][aria-label="Columns"]')?.textContent ?? '';
  const count = host.querySelector<HTMLElement>('aside[aria-label="Columns"] h3 button');
  assert.match(count?.textContent ?? '', /^Columns \d+ of \d+$/u);
  assert.equal(count?.getAttribute('aria-expanded'), 'false');
  assert.doesNotMatch(columns(), /Legal name/u);
  await click(count);
  assert.equal(count?.getAttribute('aria-expanded'), 'true');
  assert.match(columns(), /Legal name/u);
});

const cells = () => host.querySelector('[role="region"][aria-label="Worksheet cells"]');

it('opens a spreadsheet with formulas for reading only, with the same row of controls while a cell is selected', async () => {
  const { client } = sheetsStoryServer({ seed: 'formulas' });
  const served = { ...client };
  const save = vi.spyOn(served, 'workbookSave');
  const copyMapping = vi.spyOn(served, 'workbookCopyMapping');
  await renderLibrary(served, 'installed');
  await vi.waitFor(() => assert.ok(host.querySelector('li[aria-label="Onboarding list.xlsx"]')));
  await click(host.querySelector<HTMLElement>('li[aria-label="Onboarding list.xlsx"]'));
  await vi.waitFor(() => assert.ok(host.querySelector('section[aria-label="Preview"]')));
  assert.doesNotMatch(host.textContent ?? '', /formulas|formatting|cannot edit|read.only/iu);
  assert.equal(cells()?.getAttribute('aria-description'), 'This spreadsheet contains formulas or formatting Relay cannot edit.');
  assert.ok(cells()?.querySelector('table[aria-label="Worksheet table"]:not([role])'));
  const row = host.querySelector('section[aria-label="Preview"] .ds-toolbar-row');
  const controls = () => [...row?.querySelectorAll('input, button:not([aria-label="Clear search"])') ?? []].map(node => node.getAttribute('aria-label') ?? node.textContent);
  assert.deepEqual(controls(), ['Search this sheet', 'Worksheet', 'Columns 1 of 1']);

  const cell = host.querySelector<HTMLElement>('tbody td:nth-child(2)');
  assert.ok(cell);
  await act(async () => {
    cell.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    window.dispatchEvent(new MouseEvent('mouseup'));
    cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    cell.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  assert.deepEqual(controls(), ['Search this sheet', 'Worksheet', 'Columns 1 of 1']);
  assert.equal(cells()?.querySelector('input, textarea, [contenteditable]') === null, true);
  await click(host.querySelector<HTMLElement>('aside[aria-label="Columns"] h3 button'));
  assert.ok(document.body.querySelector('[role="dialog"][aria-label="Columns"]'));
  assert.equal(document.body.querySelector('button[data-mapping-field]') === null, true);
  assert.equal(save.mock.calls.length + copyMapping.mock.calls.length, 0);
});

it.each([
  ['installed', 'This spreadsheet contains formulas or formatting Relay cannot edit. To change columns, import this worksheet as a CSV file.'],
  ['sample', 'This spreadsheet contains formulas or formatting Relay cannot edit.'],
] as const)('says in Columns why a spreadsheet with formulas is read-only on an %s dashboard', async (access, reason) => {
  await renderLibrary(sheetsStoryServer({ seed: 'formulas' }).client, access);
  await vi.waitFor(() => assert.ok(host.querySelector('li[aria-label="Onboarding list.xlsx"]')));
  await click(host.querySelector<HTMLElement>('li[aria-label="Onboarding list.xlsx"]'));
  await vi.waitFor(() => assert.ok(host.querySelector('section[aria-label="Preview"]')));
  await click(host.querySelector<HTMLElement>('aside[aria-label="Columns"] h3 button'));
  const columns = document.body.querySelector('[role="dialog"][aria-label="Columns"]');
  assert.equal(columns?.querySelector('p')?.textContent, reason);
  assert.match(columns?.textContent ?? '', /Employee ID/u);
  assert.equal(columns?.querySelector('button, input, select') === null, true);
});

it('describes a worksheet whose columns do not all match to a screen reader', async () => {
  await openLibrary('sample');
  await click(host.querySelector<HTMLElement>('li[aria-label="Onboarding list.xlsx"]'));
  const picker = () => host.querySelector<HTMLElement>('button[aria-label="Worksheet"]');
  const description = () => document.getElementById(picker()?.getAttribute('aria-describedby') ?? '')?.textContent;
  assert.equal(description(), 'Sheet1');
  assert.equal(cells()?.hasAttribute('aria-description'), false);
  await click(picker());
  await click(document.body.querySelectorAll<HTMLElement>('[role="menu"][aria-label="Worksheets"] [role="menuitemradio"]')[1]);
  assert.equal(description(), 'Sheet2, only 0 of 1 columns matched');
});

it.each(['installed', 'sample'] as const)('leaves the page as it is while the worksheet list or the columns are open (%s)', async access => {
  await openLibrary(access);
  await click(host.querySelector<HTMLElement>('li[aria-label="Onboarding list.xlsx"]'));
  await vi.waitFor(() => assert.ok(host.querySelector('section[aria-label="Preview"]')));
  const outline = () => [...host.querySelectorAll('section[aria-label="Preview"] :is(div, input, button, table)')].map(node => `${node.tagName} ${node.className}`);
  const closed = outline();
  await click(host.querySelector<HTMLElement>('button[aria-label="Worksheet"]'));
  assert.ok(document.body.querySelector('[role="menu"][aria-label="Worksheets"]'));
  assert.deepEqual(outline(), closed);
  if (access === 'installed') return;
  await vi.waitFor(() => assert.ok(document.body.querySelector('[role="menu"][aria-label="Worksheets"]')?.contains(document.activeElement)));
  await click(host.querySelector<HTMLElement>('aside[aria-label="Columns"] h3 button'));
  assert.ok(document.body.querySelector('[role="dialog"][aria-label="Columns"]'));
  assert.deepEqual(outline(), closed);
});

it('puts the worksheet choice beside the search in the editable view and leaves it out for one worksheet', async () => {
  await openLibrary();
  await click(host.querySelector<HTMLElement>('li[aria-label="Onboarding list.xlsx"]'));
  await vi.waitFor(() => assert.ok(host.querySelector('section[aria-label="Preview"]')));
  assert.ok(host.querySelector('.ds-toolbar-row input[aria-label="Search this sheet"]'));
  assert.ok(host.querySelector('.ds-toolbar-row button[aria-label="Worksheet"]'));
  await click(button('Spreadsheets'));
  await click(host.querySelector<HTMLElement>('li[aria-label="Imported contacts.xlsx"]'));
  await vi.waitFor(() => assert.ok(host.querySelector('section[aria-label="Preview"]')));
  assert.equal(host.querySelector('button[aria-label="Worksheet"]') === null, true);
});

it('caps a long menu at 280px and scrolls the rest', async () => {
  await openLibrary();
  await click(host.querySelector<HTMLElement>('[aria-label="Actions for Onboarding list.xlsx"]'));
  const menu = document.body.querySelector('[role="menu"]');
  assert.ok(menu);
  assert.ok(menu.classList.contains('max-h-[280px]'));
  assert.ok(menu.classList.contains('overflow-y-auto'));
});

it('says that no spreadsheet matches the search', async () => {
  await openLibrary();
  await type(host.querySelector<HTMLInputElement>('input[aria-label="Search spreadsheets"]'), 'zzz');
  assert.match(host.textContent ?? '', /No spreadsheets match(?!\.)/u);
});

const toasts = () => [...document.body.querySelectorAll('[data-slot="toast-title"]')].map(title => title.textContent);

const UNUSABLE_DRAFT: EditableWorkbook = { ...DRAFT, sheets: [{ ...DRAFT.sheets[0], rows: [
  { id: 'h', cells: [{ value: 'Employee ID' }] }, { id: 'a', cells: [{ value: '10000001' }] }, { id: 'b', cells: [{ value: 'unknown' }] },
] }] };
const titleLine = (role: 'alert' | 'status') => host.querySelector(`header p [role="${role}"]`)?.textContent;
const gridUnderTitle = () => host.querySelector('header + section[aria-label="Preview"]');

it('counts the rows without a usable employee ID in the line under the import name', async () => {
  picked.workbook = UNUSABLE_DRAFT;
  await openLibrary();
  await pickFile();
  await vi.waitFor(() => assert.equal(titleLine('status'), '1 row without a usable employee ID'));
  assert.ok(host.querySelector('header p button[aria-label="Add a tag to New hires"]'));
  assert.ok(gridUnderTitle());
  assert.deepEqual(toasts(), []);
});

async function checkLockedImport(adding: boolean) {
  assert.equal(draftName()?.readOnly, true);
  await type(draftName(), 'Later name');
  assert.equal(draftName()?.value, 'New hires');
  assert.ok(host.querySelector('header p')?.textContent?.includes('HR'));
  assert.ok(!host.querySelector('button[aria-label="Remove tag"]'));
  const addTag = host.querySelector('header p button[aria-label="Add a tag to New hires"]:disabled');
  assert.ok(addTag);
  const reason = adding ? 'Tags are locked while the spreadsheet is being added' : 'Choose Add to library to check the save';
  const explanation = addTag.closest<HTMLElement>('[role="group"]');
  assert.ok(explanation);
  assert.equal(explanation.getAttribute('aria-label'), reason);
  assert.equal(explanation.getAttribute('data-hover-label'), reason);
  assert.equal(explanation.tabIndex, 0);
  await act(async () => explanation.focus());
  assert.ok(document.activeElement === explanation);
  assert.equal(document.querySelector('[role="tooltip"]')?.textContent, reason);
  await act(async () => explanation.blur());
  const columns = host.querySelector('aside[aria-label="Columns"]');
  assert.ok(columns);
  assert.ok(!columns.querySelector('[data-mapping-field]'));
  assert.match(columns.textContent ?? '', /Employee IDEmployee ID/u);
  for (const label of ['Add to library', 'Discard']) assert.equal(button(label, host)?.matches(':disabled'), adding);
}

it.each(['delayed', 'lost'])('keeps the submitted name, tags and columns read-only for a %s Add reply', async reply => {
  picked.workbook = UNUSABLE_DRAFT;
  const { client } = sheetsStoryServer();
  const release = Promise.withResolvers<void>();
  const workbookImport: DashboardClient['workbookImport'] = async request => {
    await release.promise;
    if (reply === 'lost') throw new TypeError('Failed to fetch');
    return client.workbookImport(request);
  };
  await renderLibrary({ ...client, workbookImport }, 'installed');
  await vi.waitFor(() => assert.ok(host.querySelector('li[aria-label="Onboarding list.xlsx"]')));
  await pickFile();
  await vi.waitFor(() => assert.ok(host.querySelector('[aria-label="Employee ID column, Employee ID"]')));
  await click(host.querySelector('button[aria-label="Add a tag to New hires"]'));
  await click([...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find(item => item.textContent === 'HR'));
  const addTag = host.querySelector<HTMLButtonElement>('header p button[aria-label="Add a tag to New hires"]');
  assert.ok(addTag);
  assert.equal(addTag.tabIndex, 0);
  assert.ok(addTag.closest('[role="group"][tabindex="0"]') === null);
  await click(button('Add to library', host));
  await checkLockedImport(true);
  await act(async () => release.resolve());
  if (reply === 'delayed') await vi.waitFor(() => assert.ok(!draftName()));
  else {
    await vi.waitFor(() => assert.equal(titleLine('alert'), 'Choose Add to library to check the save'));
    await checkLockedImport(false);
  }
});

it('shows an unconfirmed Add in place of the employee ID count, because the operator must act on it', async () => {
  picked.workbook = UNUSABLE_DRAFT;
  const { client } = sheetsStoryServer();
  await renderLibrary({ ...client, workbookImport: async () => { throw new TypeError('Failed to fetch'); } }, 'installed');
  await vi.waitFor(() => assert.ok(host.querySelector('li[aria-label="Onboarding list.xlsx"]')));
  await pickFile();
  await vi.waitFor(() => assert.ok(titleLine('status')));
  await click(button('Add to library', host));
  await vi.waitFor(() => assert.equal(titleLine('alert'), 'Choose Add to library to check the save'));
  assert.equal(titleLine('status'), undefined);
  assert.ok(gridUnderTitle());
});

const refusedImport = (code: ErrorCatalogCode) => new DashboardClientError({ kind: 'http', code, status: 422, message: ERROR_CATALOG[code].text });

it.each([
  ['may already be added when the answer is lost', new TypeError('Failed to fetch'), 'Check the list before adding again'],
  ['has no direct link', refusedImport('SHAREPOINT_LINK_UNSUPPORTED'), 'Choose a direct workbook link'],
  ['is too large', refusedImport('SHAREPOINT_DOWNLOAD_TOO_LARGE'), 'The workbook is too large'],
])('keeps the SharePoint dialog open without a toast and says there that the spreadsheet %s', async (_case, failure, sentence) => {
  const { client } = sheetsStoryServer();
  await renderLibrary({ ...client, workbookImport: async () => { throw failure; } }, 'installed');
  await vi.waitFor(() => assert.ok(host.querySelector('li[aria-label="Onboarding list.xlsx"]')));
  await click(button('Import', host));
  await click([...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.startsWith('SharePoint link')));
  await type(document.body.querySelector('input[aria-label="Workbook link"]'), 'https://example.test/roster.xlsx');
  await type(document.body.querySelector('[role="dialog"] input[aria-label="Name"]'), 'Roster 2');
  await click(button('Add', dialog() ?? undefined));
  await vi.waitFor(() => assert.equal(dialog()?.querySelector('[data-notice]')?.textContent, sentence));
  if (failure instanceof TypeError) {
    assert.ok(!button('Add', dialog() ?? undefined));
    await click(button('Check list', dialog() ?? undefined));
    await vi.waitFor(() => assert.ok(!dialog()));
  }
  assert.deepEqual(toasts(), []);
});

it('keeps an unconfirmed library change on the page until a read settles it', async () => {
  const { client } = sheetsStoryServer({ action: 'lost' });
  const status = vi.fn<DashboardClient['workbookLibraryActionStatus']>(async () => { throw new TypeError('Failed to fetch'); });
  const served = { ...client, workbookLibraryActionStatus: status };
  await renderLibrary(served, 'installed');
  await vi.waitFor(() => assert.ok(host.querySelector('button[aria-label="Pin Hiring tracker.xlsx"]')));
  await click(host.querySelector<HTMLElement>('button[aria-label="Pin Hiring tracker.xlsx"]'));
  const row = () => host.querySelector('li[aria-label="Hiring tracker.xlsx"] [data-notice]');
  await vi.waitFor(() => assert.equal(row()?.textContent, 'Save not confirmed'));
  assert.deepEqual(toasts(), []);
  const reads = status.mock.calls.length;
  await click(row()?.querySelector<HTMLElement>('button[aria-label="Retry"]'));
  await vi.waitFor(() => assert.equal(status.mock.calls.length, reads + 1));
  assert.ok(row(), 'a failed read keeps the row');
  await act(async () => root?.render(null));
  await renderLibrary(served, 'installed');
  await vi.waitFor(() => assert.ok(row(), 'the row is back when the operator returns to Spreadsheets'));
  status.mockImplementation(async () => ({ state: 'retired', code: 'WORKBOOK_ACTION_RETIRED', message: ERROR_CATALOG.WORKBOOK_ACTION_RETIRED.text }));
  await click(row()?.querySelector<HTMLElement>('button[aria-label="Retry"]'));
  await vi.waitFor(() => assert.ok(row() === null));
  assert.deepEqual(toasts(), ['The change was not saved, make it again']);
});

it('says in the line under the title what to do after a refused column save', async () => {
  const { client } = sheetsStoryServer({ save: 'refused' });
  await renderLibrary(client, 'installed');
  await vi.waitFor(() => assert.ok(host.querySelector('li[aria-label="Imported contacts.xlsx"]')));
  await click([...host.querySelectorAll<HTMLElement>('li[aria-label="Imported contacts.xlsx"] *')].findLast(node => node.textContent === 'Imported contacts.xlsx'));
  const field = () => [...host.querySelectorAll<HTMLElement>('button[aria-label]')].find(node => /column, not mapped/u.test(node.getAttribute('aria-label') ?? ''));
  await vi.waitFor(() => assert.ok(field()));
  await click(field());
  await click(document.body.querySelector<HTMLElement>('[role="menuitemradio"]'));
  await vi.waitFor(() => assert.equal(titleLine('alert'), 'Columns not saved, go back to discard them'));
  assert.deepEqual(toasts(), []);
});

it('says that a chosen file is over 20 MB without reading it', async () => {
  await openLibrary();
  const arrayBuffer = vi.fn(async () => new ArrayBuffer(1));
  const input = fileInput();
  assert.ok(input);
  Object.defineProperty(input, 'files', { configurable: true, value: [{ name: 'Large.xlsx', size: 20 * 1024 * 1024 + 1, arrayBuffer }] });
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
  assert.deepEqual(toasts(), ['That file is over 20 MB']);
  assert.equal(arrayBuffer.mock.calls.length, 0);
  assert.equal(draftName() === null, true);
});

it('reports an import refusal without the workbook name', async () => {
  const { client } = sheetsStoryServer();
  await renderLibrary({ ...client, workbookImport: async () => { throw refusedImport('WORKBOOK_NAME_EXISTS'); } }, 'installed');
  await vi.waitFor(() => assert.ok(host.querySelector('li[aria-label="Onboarding list.xlsx"]')));
  await pickFile();
  await vi.waitFor(() => assert.ok(gridUnderTitle()));
  await click(button('Add to library', host));
  await vi.waitFor(() => assert.deepEqual(toasts(), ['That name is already in use']));
  assert.equal(draftName()?.value, 'New hires');
});
