// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, it, vi } from 'vitest';
import { PageTagContext } from '../../../../../src/dashboard/ds/primitives/page-notice-model.js';
import { ReadOnlyTag, ToastProvider, TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';
import type { DashboardClient } from '../../../../../src/dashboard/client/index.js';
import { DashboardAccessContext } from '../../../../../src/dashboard/state/client-context-model.js';
import { DashboardClientProvider } from '../../../../../src/dashboard/state/client-context.js';
import { createServedClock, ServedClockContext } from '../../../../../src/dashboard/state/served-clock.js';
import { ViewNavigationContext, type ViewRoute } from '../../../../../src/dashboard/app/navigation/view-route-model.js';
import type { EditableWorkbook } from '../../../../../src/rules/spreadsheets/workbook-io.js';
import { dailyRecordsFixture } from '../../../../support/fixtures/dashboard/daily-records-fixture.js';
import { sheetsStoryServer } from '../../../../support/fixtures/dashboard/spreadsheets-story-fixtures.js';

const DRAFT: EditableWorkbook = { name: 'file', themes: [], hasFormulas: false, sheets: [{ id: 'people', name: 'People', width: 1, hidden: [],
  rows: [{ id: 'h', cells: [{ value: 'Email' }] }, { id: 'r', cells: [{ value: 'avery@example.test' }] }] }] };
vi.mock('../../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-import-client.js', () => ({ importSpreadsheetInWorker: async () => DRAFT }));
const { SheetsV2 } = await import('../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js');

let navigateTo: (route: ViewRoute) => void;
function RouteHost({ children }: { children: ReactNode }) {
  const [route, setRoute] = useState<ViewRoute>({});
  navigateTo = setRoute;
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
  await act(async () => root?.unmount());
  root = undefined;
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const button = (text: string, within: ParentNode = document.body) =>
  [...within.querySelectorAll<HTMLElement>('button')].find(node => node.textContent?.trim() === text);
const view = (value: string) => host.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`);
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
  await act(async () => root?.render(createElement(DashboardClientProvider, { client: { ...client, dailyRecords: async query => dailyRecordsFixture(query) },
    children: createElement(ServedClockContext.Provider, { value: createServedClock('2026-12-21T20:00:00Z') },
      createElement(DashboardAccessContext.Provider, { value: access },
        createElement(PageTagContext.Provider, { value: access === 'sample' && createElement(ReadOnlyTag) }, page))) })));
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

it('keeps an edited import draft while the operator looks at Records', async () => {
  await openLibrary();
  await pickFile();
  await type(draftName(), 'December hires');
  await act(async () => navigateTo({ spreadsheetsView: 'records' }));
  await vi.waitFor(() => assert.ok(host.querySelector('[aria-label="Daily record worksheet"]')));
  await act(async () => navigateTo({ spreadsheetsView: 'references' }));
  assert.equal(draftName()?.value, 'December hires');
  assert.equal(draftName()?.closest('[hidden]') === null, true);
});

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

it('shows the References and Records switch only on the main page', async () => {
  await openLibrary();
  assert.ok(view('records'));
  await pickFile();
  assert.ok(!view('records'));
  await click(button('Discard', host));
  assert.ok(view('records'));
  await click(host.querySelector<HTMLElement>('li[aria-label="Onboarding list.xlsx"]'));
  assert.ok(!view('records'));
  await click(button('Spreadsheets', host));
  assert.ok(view('records'));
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

it('discards an unchanged import draft without a question', async () => {
  await openLibrary();
  await pickFile();
  await click(button('Discard', host));
  assert.equal(dialog() === null, true);
  assert.equal(draftName() === null, true);
});

it('shows one Read-only tag beside the title of an open spreadsheet', async () => {
  await openLibrary('sample');
  await click(host.querySelector<HTMLElement>('li[aria-label="Onboarding list.xlsx"]'));
  const heading = host.querySelector('[data-sheet] header');
  assert.match(heading?.textContent ?? '', /^Onboarding list\.xlsxRead-only/u);
  assert.equal(host.querySelectorAll('[aria-label="Read-only"]').length, 1);
  assert.doesNotMatch(host.textContent ?? '', /Sample dashboard is read-only/u);
});

it('keeps the column names of a read-only spreadsheet behind the count', async () => {
  await openLibrary('sample');
  await click(host.querySelector<HTMLElement>('li[aria-label="Onboarding list.xlsx"]'));
  const columns = () => host.querySelector('aside[aria-label="Columns"]')?.textContent ?? '';
  const count = host.querySelector<HTMLElement>('aside[aria-label="Columns"] h3 button');
  assert.match(count?.textContent ?? '', /^Columns \d+ of \d+$/u);
  assert.equal(count?.getAttribute('aria-expanded'), 'false');
  assert.doesNotMatch(columns(), /Legal name/u);
  await click(count);
  assert.equal(count?.getAttribute('aria-expanded'), 'true');
  assert.match(columns(), /Legal name/u);
});

it('caps a long menu at 280px and scrolls the rest', async () => {
  await openLibrary();
  await click(host.querySelector<HTMLElement>('[aria-label="Actions for Onboarding list.xlsx"]'));
  const menu = document.body.querySelector('[role="menu"]');
  assert.ok(menu);
  assert.ok(menu.classList.contains('max-h-[280px]'));
  assert.ok(menu.classList.contains('overflow-y-auto'));
});

it('mentions the tag filter in the no-match text only while one is set', async () => {
  await openLibrary();
  await type(host.querySelector<HTMLInputElement>('input[aria-label="Search spreadsheets"]'), 'zzz');
  assert.match(host.textContent ?? '', /No spreadsheets match\.\s*Try another name\./u);
  assert.doesNotMatch(host.textContent ?? '', /clear the tag filter/u);
});

it('offers the record exports before the table rows', async () => {
  await openLibrary();
  await click(view('records'));
  await vi.waitFor(() => assert.ok(host.querySelector('[aria-label="Daily record worksheet"]')));
  const exports = button('Export', host);
  const table = host.querySelector('[aria-label="Daily record worksheet"]');
  assert.ok(exports && table);
  assert.ok(exports.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING);
});
