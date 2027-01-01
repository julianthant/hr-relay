// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, it, vi } from 'vitest';
import { createDashboardClient, type DashboardClient } from '../../../../../src/dashboard/client/index.js';
import { ToastProvider, TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';
import { DashboardAccessContext } from '../../../../../src/dashboard/state/client-context-model.js';
import { DashboardClientProvider } from '../../../../../src/dashboard/state/client-context.js';
import { useLibrarySheets } from '../../../../../src/dashboard/state/search-wiring-adapter.js';
import { useSpreadsheetWiringAdapter, useWorkbookSession } from '../../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { SheetsV2 } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js';
import { disposeHttpRouteHarness, harness } from '../../../../support/helpers/backend/http-route-harness.js';

afterEach(disposeHttpRouteHarness);

const BASE = '/api/v1/workbooks';
const CATALOG = `${BASE}/catalog`;
const catalogReads = ['list', 'catalog', 'compatibility', 'types'].map(route => `${BASE}/${route}`).sort();
const headings = (host: HTMLElement) => [...host.querySelectorAll('h1')].map(node => node.textContent);
const heading = (host: HTMLElement, name: string) => assert.ok(headings(host).includes(name));
const preview = (host: HTMLElement) => host.querySelector('section[aria-label="Preview"]');
const row = (host: HTMLElement, name: string) => host.querySelector(`li[aria-label="${name}"]`);
const button = (host: HTMLElement, label: string) => [...host.querySelectorAll('button')].find(node => node.textContent?.trim() === label);

function workbook(name: string, value: string) {
  return { name, themes: [], hasFormulas: false, sheets: [{ id: 'page', name: 'Sheet 1', width: 1, hidden: [], rows: [
    { id: 'header', cells: [{ value: 'Sample' }] }, { id: 'first', cells: [{ value }] },
  ] }] };
}

function visibilityControl() {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  return {
    show: (next: DocumentVisibilityState) => act(async () => {
      visibility.mockReturnValue(next);
      document.dispatchEvent(new Event('visibilitychange'));
    }),
    [Symbol.dispose]: () => visibility.mockRestore(),
  };
}

type Request = { path: string; method: string; signal?: AbortSignal | null };

async function visibilityTransport() {
  const { app, database } = await harness();
  const sent: Request[] = [];
  const gates = new Map<string | undefined, { failure?: boolean; wait: Promise<void>; served: Request[] }>();
  const client = createDashboardClient({ baseUrl: 'http://localhost', fetchImpl: async (url, init) => {
    const { pathname: path } = new URL(url);
    const method = init?.method ?? 'GET';
    const request = { path, method, signal: init?.signal };
    sent.push(request);
    const held = gates.get(path) ?? gates.get(undefined);
    const response = await app.request(url, { ...init,
      signal: undefined, headers: { ...Object.fromEntries(new Headers(init?.headers)), host: 'localhost', origin: 'http://localhost' },
    });
    await held?.wait;
    held?.served.push(request);
    return held?.failure ? Response.json({ state: 'error' }, { status: 500 }) : response;
  } });
  const first = await client.workbookCreate(workbook('First fixture.xlsx', 'First sample row'));
  const second = await client.workbookCreate(workbook('Second fixture.xlsx', 'Second sample row'));
  sent.length = 0;
  return { client, sent, first, second, stored: () => database.authority.workbooks.read(first.libraryId), hold(this: void, path?: string, failure?: boolean) {
    assert.equal(gates.has(path), false);
    const held = Promise.withResolvers<void>();
    const heldGate = { failure, wait: held.promise, served: [] as Request[] };
    gates.set(path, heldGate);
    return {
      served: heldGate.served,
      detach: () => { if (gates.get(path) === heldGate) gates.delete(path); },
      release: () => act(async () => {
        held.resolve();
        await held.promise;
      }),
    };
  } };
}

function PaletteFiles({ client }: { client: DashboardClient }) {
  const { sheets, unavailable } = useLibrarySheets(client, true);
  return createElement('output', { 'aria-label': 'Search spreadsheets' }, unavailable ?? sheets.map(sheet => sheet.name).join(', '));
}

function StartWorkbookDemand() {
  const { compatibility } = useSpreadsheetWiringAdapter(true, null, { showCatalog: true, loadList: false });
  return createElement('output', { 'aria-label': 'Start catalog' }, compatibility ? 'Ready' : 'Waiting');
}

function WorkbookActions({ client, ids }: { client: DashboardClient; ids: { first: string; second: string } }) {
  const adapter = useWorkbookSession(client);
  return createElement('div', null,
    createElement('button', { onClick: () => void adapter.open(ids.first) }, 'Open first from action'),
    createElement('button', { onClick: () => void adapter.open(ids.second) }, 'Open second from action'));
}

type MountedSheets = (shown: boolean, search?: boolean, start?: boolean) => Promise<void>;

async function withSpreadsheetView(run: (world: Awaited<ReturnType<typeof visibilityTransport>> & {
  host: HTMLElement; mount: MountedSheets; show: ReturnType<typeof visibilityControl>['show'];
}) => Promise<void>) {
  const transport = await visibilityTransport();
  using visibility = visibilityControl();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const mount: MountedSheets = (shown, search, start) => act(async () => {
    const children = createElement(DashboardAccessContext.Provider, { value: 'installed' }, createElement(ToastProvider, null,
      createElement(TooltipProvider, null, shown ? createElement(SheetsV2) : null),
      search ? createElement(PaletteFiles, { client: transport.client }) : null,
      start ? createElement(StartWorkbookDemand) : null,
      createElement(WorkbookActions, { client: transport.client, ids: { first: transport.first.libraryId, second: transport.second.libraryId } })));
    root.render(createElement(DashboardClientProvider, { client: transport.client, children }));
  });
  try { await run({ ...transport, host, mount, show: visibility.show }); }
  finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
}

function click(element: Element | null | undefined) {
  assert.ok(element instanceof HTMLElement);
  return act(async () => element.click());
}

function assertDelivered(served: readonly Request[], expected: readonly Request[]) {
  assert.equal(served.length, expected.length);
  for (const request of expected) assert.ok(served.includes(request), `missing held response for ${request.path}`);
}

it('parks hidden spreadsheet library reads and discards the pending group when Settings closes', () =>
  withSpreadsheetView(async ({ host, sent, mount, show, hold }) => {
    const first = hold();
    await mount(true);
    heading(host, 'Spreadsheets');
    assert.equal(sent.length, 0);
    await show('visible');
    assert.deepEqual(sent.map(request => request.path).sort(), catalogReads);
    const hidden = sent.slice();
    await show('hidden');
    assert.ok(hidden.every(request => request.signal?.aborted));
    first.detach();
    const closing = hold();
    await show('visible');
    const closed = sent.slice(4);
    assert.deepEqual(closed.map(request => request.path).sort(), catalogReads);
    await mount(false);
    assert.ok(closed.every(request => request.signal?.aborted));
    assert.equal(host.querySelector('section[aria-label="Spreadsheets"]') === null, true);
    closing.detach();
    await closing.release();
    await first.release();
    await vi.waitFor(() => assertDelivered(first.served, hidden));
    await vi.waitFor(() => assertDelivered(closing.served, closed));
    await show('hidden');
    await mount(true);
    assert.equal(sent.length, 8);
    await show('visible');
    await vi.waitFor(() => assert.ok(row(host, 'Second fixture.xlsx')));
    assert.deepEqual(sent.slice(8).map(request => request.path).sort(), catalogReads);
    await show('hidden');
    await show('visible');
    assert.equal(sent.length, 12);
    assert.ok(sent.every(request => request.method === 'GET'));
  }));

it('reads only the selected spreadsheet on return and ignores late previews after selection changes', () =>
  withSpreadsheetView(async ({ host, sent, first, second, mount, show, hold }) => {
    await show('visible');
    await mount(true);
    await vi.waitFor(() => assert.ok(row(host, first.workbook.name)));
    const firstPath = `${BASE}/${first.libraryId}`, secondPath = `${BASE}/${second.libraryId}`;
    const initial = sent.length;
    const older = hold();
    await click(row(host, first.workbook.name));
    heading(host, first.workbook.name);
    assert.equal(sent.at(-1)?.path, firstPath);
    const replaced = sent.at(-1);
    await click(button(host, 'Spreadsheets'));
    assert.ok(replaced?.signal?.aborted);
    older.detach();
    await show('hidden');
    await click(row(host, second.workbook.name));
    heading(host, second.workbook.name);
    assert.equal(sent.length, initial + 1);
    const interrupted = hold();
    await show('visible');
    assert.equal(sent.at(-1)?.path, secondPath);
    const hidden = sent.at(-1);
    await show('hidden');
    assert.ok(hidden?.signal?.aborted);
    interrupted.detach();
    await show('visible');
    await vi.waitFor(() => assert.match(preview(host)?.textContent ?? '', /Second sample row/u));
    assert.deepEqual(sent.slice(initial).map(({ path, method }) => [method, path]), [
      ['GET', firstPath], ['GET', secondPath], ['GET', secondPath],
    ]);
    await older.release();
    await interrupted.release();
    await vi.waitFor(() => {
      assert.deepEqual(older.served, [replaced]);
      assert.deepEqual(interrupted.served, [hidden]);
    });
    assert.match(preview(host)?.textContent ?? '', /Second sample row/u);
    assert.doesNotMatch(host.textContent ?? '', /First sample row/u);
    await show('hidden');
    await show('visible');
    assert.equal(sent.length, initial + 3);

    await click(button(host, 'Spreadsheets'));
    const closing = hold(firstPath);
    await click(row(host, first.workbook.name));
    const closed = sent.at(-1);
    assert.equal(closed?.path, firstPath);
    await mount(false);
    assert.ok(closed?.signal?.aborted);
    closing.detach();
    await closing.release();
    await mount(true);
    await vi.waitFor(() => assert.ok(row(host, first.workbook.name)));
    assert.deepEqual(sent.slice(initial + 4).map(request => request.path), [`${BASE}/list`]);
    await click(row(host, first.workbook.name));
    await vi.waitFor(() => assert.match(preview(host)?.textContent ?? '', /First sample row/u));
    assert.equal(sent.length, initial + 6);
    assert.equal(sent.at(-1)?.path, firstPath);
  }));

it('finishes the mapping save readback started by Set up columns while the document is hidden', () =>
  withSpreadsheetView(async ({ host, sent, first, mount, show, hold, stored }) => {
    await show('visible');
    await mount(true);
    await vi.waitFor(() => assert.ok(row(host, first.workbook.name)));
    await click(row(host, first.workbook.name));
    await vi.waitFor(() => assert.ok(button(host, 'Set up columns')));
    const path = `${BASE}/${first.libraryId}`, start = sent.length;
    const readback = hold(path);
    await click(button(host, 'Set up columns'));
    await vi.waitFor(() => assert.deepEqual(sent.slice(start).map(({ method, path }) => [method, path]), [
      ['POST', `${path}/save`], ['GET', path],
    ]));
    const accepted = sent.at(-1);
    await show('hidden');
    assert.equal(accepted?.signal?.aborted, false);
    assert.equal(stored()?.version, first.version + 1);
    assert.ok(stored()?.workbook.sheets[0].columnBindings?.length);
    readback.detach();
    await readback.release();
    await vi.waitFor(() => assert.equal(button(host, 'Set up columns') === undefined, true));
    assert.equal(button(host, 'Reload columns') === undefined, true);
    assert.deepEqual(sent.slice(start + 2).map(request => request.path).sort(), catalogReads.filter(path => path !== `${BASE}/list`));
    await show('visible');
    assert.equal(sent.length, start + 5);
    assert.equal(stored()?.version, first.version + 1);
  }));

const palette = (host: HTMLElement) => host.querySelector('output[aria-label="Search spreadsheets"]')?.textContent ?? '';

it.each([
  { first: 'Settings', settledFirst: 'catalog' },
  { first: 'Search', settledFirst: 'compatibility' },
])('shares one catalog when $first opens first and $settledFirst answers first', ({ first: firstOwner, settledFirst }) =>
  withSpreadsheetView(async ({ host, sent, first, mount, show, hold }) => {
    await show('visible');
    const catalog = hold(CATALOG), compatibility = hold(`${BASE}/compatibility`);
    await mount(firstOwner === 'Settings', firstOwner === 'Search');
    await mount(true, true);
    assert.deepEqual(sent.map(request => request.path).sort(), catalogReads);
    if (settledFirst === 'catalog') {
      await catalog.release();
      await vi.waitFor(() => assert.match(palette(host), /First fixture\.xlsx/u));
      assert.equal(row(host, first.workbook.name) === null, true);
    } else {
      await compatibility.release();
      assert.equal(row(host, first.workbook.name) === null, true);
      assert.equal(palette(host), '');
    }
    await catalog.release();
    await compatibility.release();
    await vi.waitFor(() => {
      assert.ok(row(host, first.workbook.name));
      assert.match(palette(host), /First fixture\.xlsx/u);
    });
    assert.deepEqual(sent.map(request => request.path).sort(), catalogReads);
    assert.equal(host.querySelector('section[aria-label="Spreadsheets"] [role="alert"]') === null, true);
  }));

it('keeps the catalog read for Search when Settings leaves', () =>
  withSpreadsheetView(async ({ host, sent, first, mount, show, hold }) => {
    await show('visible');
    const catalog = hold(CATALOG);
    await mount(true);
    await mount(true, true);
    const catalogRequests = sent.filter(request => request.path === CATALOG);
    assert.equal(catalogRequests.length, 1);
    await mount(false, true);
    assert.equal(catalogRequests[0]?.signal?.aborted, false);
    catalog.detach();
    await catalog.release();
    await vi.waitFor(() => assert.match(palette(host), /First fixture\.xlsx/u));
    await mount(true, true);
    await vi.waitFor(() => assert.ok(row(host, first.workbook.name)));
    assert.equal(sent.filter(request => request.path === CATALOG).length, 1);
  }));

it('shares a real catalog failure and retries with a matching catalog and compatibility', () =>
  withSpreadsheetView(async ({ host, sent, first, mount, show, hold }) => {
    await show('visible');
    const unavailable = hold(CATALOG, true);
    await mount(true);
    await mount(true, true);
    assert.equal(sent.filter(request => request.path === CATALOG).length, 1);
    unavailable.detach();
    await unavailable.release();
    await vi.waitFor(() => {
      assert.ok(button(host, 'Retry'));
      assert.match(palette(host), /unavailable/iu);
    });
    assert.equal(row(host, first.workbook.name) === null, true);
    await click(button(host, 'Retry'));
    await vi.waitFor(() => {
      assert.ok(row(host, first.workbook.name));
      assert.match(palette(host), /First fixture\.xlsx/u);
    });
    assert.equal(sent.filter(request => request.path === CATALOG).length, 2);
    assert.equal(button(host, 'Retry') === undefined, true);
  }));

it('keeps the selected preview while Start joins for workbook compatibility', () =>
  withSpreadsheetView(async ({ host, sent, first, mount, show, hold }) => {
    await show('visible');
    await mount(true);
    await vi.waitFor(() => assert.ok(row(host, first.workbook.name)));
    const path = `${BASE}/${first.libraryId}`, opening = hold(path);
    await click(row(host, first.workbook.name));
    await mount(true, false, true);
    assert.equal(sent.filter(request => request.path === path).length, 1);
    assert.equal(sent.at(-1)?.signal?.aborted, false);
    opening.detach();
    await opening.release();
    await vi.waitFor(() => assert.match(preview(host)?.textContent ?? '', /First sample row/u));
    assert.equal(sent.filter(request => request.path === path).length, 1);
  }));

it('keeps the reopened Search retry when Settings remounts and cancels its own reads', () =>
  withSpreadsheetView(async ({ host, sent, mount, show, hold }) => {
    await show('visible');
    const unavailable = hold(CATALOG, true);
    await mount(true, true);
    unavailable.detach();
    await unavailable.release();
    await vi.waitFor(() => {
      assert.ok(button(host, 'Retry'));
      assert.match(palette(host), /unavailable/iu);
    });
    await mount(false);
    const retry = hold(CATALOG);
    await mount(false, true);
    const request = sent.at(-1);
    assert.equal(request?.path, CATALOG);
    await mount(true, true);
    assert.equal(sent.filter(entry => entry.path === CATALOG).length, 2);
    await mount(false, true);
    assert.equal(request?.signal?.aborted, false);
    retry.detach();
    await retry.release();
    await vi.waitFor(() => assert.match(palette(host), /First fixture\.xlsx/u));
    assert.deepEqual(retry.served, [request]);
    assert.equal(sent.filter(entry => entry.path === CATALOG).length, 2);
  }));

it.each([
  { first: 'Settings', leavesFirst: 'Settings' },
  { first: 'Settings', leavesFirst: 'Search' },
  { first: 'Search', leavesFirst: 'Settings' },
  { first: 'Search', leavesFirst: 'Search' },
])('cancels when the last catalog consumer leaves after $first opens first and $leavesFirst closes first', ({ first, leavesFirst }) =>
  withSpreadsheetView(async ({ host, sent, mount, show, hold }) => {
    await show('visible');
    const held = hold(CATALOG);
    await mount(first === 'Settings', first === 'Search');
    await mount(true, true);
    const requests = sent.filter(entry => entry.path === CATALOG);
    assert.equal(requests.length, 1);
    await mount(leavesFirst !== 'Settings', leavesFirst !== 'Search');
    assert.equal(requests[0]?.signal?.aborted, false);
    await mount(false);
    assert.equal(requests[0]?.signal?.aborted, true);
    held.detach();
    await held.release();
    await vi.waitFor(() => assertDelivered(held.served, requests));

    const fresh = hold(CATALOG);
    await mount(false, true);
    assert.equal(sent.filter(entry => entry.path === CATALOG).length, 2);
    assert.equal(palette(host), '');
    fresh.detach();
    await fresh.release();
    await vi.waitFor(() => assert.match(palette(host), /First fixture\.xlsx/u));
  }));

it('waits for visible Search demand and cancels a catalog when both open screens hide', () =>
  withSpreadsheetView(async ({ host, sent, mount, show, hold }) => {
    const held = hold(CATALOG);
    await mount(false, true);
    assert.equal(sent.length, 0);
    await mount(true, true);
    assert.equal(sent.length, 0);
    await show('visible');
    assert.deepEqual(sent.map(request => request.path).sort(), catalogReads);
    const request = sent.find(entry => entry.path === CATALOG);
    await show('hidden');
    assert.equal(request?.signal?.aborted, true);
    held.detach();
    await held.release();
    assert.equal(palette(host), '');
    await mount(false);
    await show('visible');
    assert.equal(sent.length, 4);
    await mount(false, true);
    await vi.waitFor(() => assert.match(palette(host), /First fixture\.xlsx/u));
    assert.deepEqual(sent.slice(4).map(entry => entry.path), [CATALOG]);
  }));

it('forces a new catalog on explicit Retry and keeps that read alive when both views leave', () =>
  withSpreadsheetView(async ({ host, sent, mount, show, hold }) => {
    await show('visible');
    const compatibility = hold(`${BASE}/compatibility`, true);
    await mount(true, true);
    compatibility.detach();
    await compatibility.release();
    await vi.waitFor(() => {
      assert.match(palette(host), /First fixture\.xlsx/u);
      assert.ok(button(host, 'Retry'));
    });
    const fresh = hold(CATALOG);
    await click(button(host, 'Retry'));
    const catalogs = sent.filter(entry => entry.path === CATALOG);
    assert.equal(catalogs.length, 2);
    await show('hidden');
    await mount(false);
    assert.equal(catalogs[1]?.signal?.aborted, false);
    fresh.detach();
    await fresh.release();
    await vi.waitFor(() => assertDelivered(fresh.served, catalogs.slice(1)));
    await show('visible');
    await mount(true, true);
    await vi.waitFor(() => assert.ok(row(host, 'First fixture.xlsx')));
    assert.equal(sent.filter(entry => entry.path === CATALOG).length, 2);
    assert.equal(button(host, 'Retry') === undefined, true);
  }));

it('resumes the selected preview when another action replaces its joined open', () =>
  withSpreadsheetView(async ({ host, sent, first, second, mount, show, hold }) => {
    await show('visible');
    await mount(true);
    await vi.waitFor(() => assert.ok(row(host, first.workbook.name)));
    const firstPath = `${BASE}/${first.libraryId}`, secondPath = `${BASE}/${second.libraryId}`;
    const initial = sent.length, older = hold(firstPath);
    await click(button(host, 'Open first from action'));
    await click(row(host, first.workbook.name));
    assert.deepEqual(sent.slice(initial).map(entry => entry.path), [firstPath]);
    const replacing = hold(secondPath);
    await click(button(host, 'Open second from action'));
    older.detach();
    assert.equal(preview(host) === null, true);
    assert.deepEqual(sent.slice(initial).map(entry => entry.path), [firstPath, secondPath]);

    const fresh = hold(firstPath);
    replacing.detach();
    await replacing.release();
    await vi.waitFor(() => assert.deepEqual(sent.slice(initial).map(entry => entry.path), [firstPath, secondPath, firstPath]));
    assert.equal(preview(host) === null, true);
    fresh.detach();
    await fresh.release();
    await vi.waitFor(() => assert.match(preview(host)?.textContent ?? '', /First sample row/u));
    await older.release();
    await vi.waitFor(() => assertDelivered(older.served, sent.slice(initial, initial + 1)));
    assert.match(preview(host)?.textContent ?? '', /First sample row/u);
    assert.doesNotMatch(host.textContent ?? '', /Second sample row/u);
    assert.equal(sent.length, initial + 3);
  }));

const startCatalog = (host: HTMLElement) => host.querySelector('output[aria-label="Start catalog"]')?.textContent;

it.each([
  { first: 'Settings', remaining: 'Start' },
  { first: 'Settings', remaining: 'Settings' },
  { first: 'Start', remaining: 'Settings' },
  { first: 'Start', remaining: 'Start' },
])('shares the pending workbook catalog when $first joins first and $remaining stays open', ({ first, remaining }) =>
  withSpreadsheetView(async ({ host, sent, mount, show, hold }) => {
    await show('visible');
    const held = hold();
    await mount(first === 'Settings', false, first === 'Start');
    await mount(true, false, true);
    assert.deepEqual(sent.map(entry => entry.path).sort(), catalogReads);
    assert.equal(startCatalog(host), 'Waiting');
    const group = sent.filter(entry => entry.path !== `${BASE}/list`);
    await mount(remaining === 'Settings', false, remaining === 'Start');
    assert.ok(group.every(entry => entry.signal?.aborted === false));
    held.detach();
    await held.release();
    if (remaining === 'Start') await vi.waitFor(() => assert.equal(startCatalog(host), 'Ready'));
    else await vi.waitFor(() => assert.ok(row(host, 'First fixture.xlsx')));
    await mount(true, false, true);
    await vi.waitFor(() => {
      assert.equal(startCatalog(host), 'Ready');
      assert.ok(row(host, 'First fixture.xlsx'));
    });
    assert.deepEqual(sent.filter(entry => entry.path !== `${BASE}/list`), group);
  }));

it.each([
  { order: 'Search replies first', close: false },
  { order: 'compatibility replies first', close: false },
  { order: 'Search closes first', close: true },
])('uses a newer Search catalog for an unfinished Settings and Start read when $order', ({ order, close }) =>
  withSpreadsheetView(async ({ host, sent, mount, show, hold }) => {
    await show('visible');
    const unavailable = hold(CATALOG, true);
    const compatibility = hold(`${BASE}/compatibility`);
    await mount(true, true);
    unavailable.detach();
    await unavailable.release();
    await vi.waitFor(() => assert.match(palette(host), /unavailable/iu));
    await mount(true);
    const retry = hold(CATALOG);
    await mount(true, true);
    await mount(true, true, true);
    assert.equal(startCatalog(host), 'Waiting');
    if (close) await mount(true, false, true);
    const catalogs = sent.filter(entry => entry.path === CATALOG);
    assert.equal(catalogs.length, 2);
    assert.equal(catalogs[1].signal?.aborted, false);
    retry.detach();
    compatibility.detach();
    if (order === 'Search replies first') {
      await retry.release();
      await vi.waitFor(() => assert.match(palette(host), /First fixture\.xlsx/u));
      assert.equal(startCatalog(host), 'Waiting');
      await compatibility.release();
    } else {
      await compatibility.release();
      await vi.waitFor(() => assert.equal(compatibility.served.length, 1));
      assert.equal(startCatalog(host), 'Waiting');
      await retry.release();
    }
    await vi.waitFor(() => {
      assert.equal(startCatalog(host), 'Ready');
      assert.ok(row(host, 'First fixture.xlsx'));
    });
    if (close) await mount(true, true, true);
    await vi.waitFor(() => assert.match(palette(host), /First fixture\.xlsx/u));
    assert.ok(button(host, 'Retry') === undefined);
    assert.deepEqual(sent.map(entry => entry.path).sort(), [...catalogReads, CATALOG].sort());
    assert.ok(sent.every(request => request.method === 'GET'));
  }));

it('refuses older compatibility when Search recovers with a newer workbook version', () =>
  withSpreadsheetView(async ({ host, client, first, mount, show, hold, sent, stored }) => {
    await show('visible');
    const unavailable = hold(CATALOG, true);
    const compatibility = hold(`${BASE}/compatibility`);
    const types = hold(`${BASE}/types`);
    await mount(true, true, true);
    unavailable.detach();
    compatibility.detach();
    await unavailable.release();
    await compatibility.release();
    await vi.waitFor(() => {
      assert.equal(compatibility.served.length, 1);
      assert.match(palette(host), /unavailable/iu);
    });
    await mount(true, false, true);
    const changed = await client.workbookSave(first.libraryId, first.version, { ...first.workbook, name: 'Updated fixture.xlsx' });
    await mount(true, true, true);
    await vi.waitFor(() => assert.match(palette(host), /Updated fixture\.xlsx/u));
    assert.equal(startCatalog(host), 'Waiting');
    types.detach();
    await types.release();
    await vi.waitFor(() => assert.ok(button(host, 'Retry')));
    assert.equal(startCatalog(host), 'Waiting');
    assert.equal(stored()?.version, changed.version);
    assert.equal(sent.filter(request => request.path === CATALOG).length, 2);
    await click(button(host, 'Retry'));
    await vi.waitFor(() => assert.equal(startCatalog(host), 'Ready'));
    assert.ok(row(host, 'Updated fixture.xlsx'));
    assert.equal(sent.filter(request => request.path === CATALOG).length, 3);
  }));
