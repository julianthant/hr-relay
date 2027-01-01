// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, it, vi } from 'vitest';
import { createDashboardClient } from '../../../../../src/dashboard/client/index.js';
import { ToastProvider, TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';
import { DashboardAccessContext } from '../../../../../src/dashboard/state/client-context-model.js';
import { DashboardClientProvider } from '../../../../../src/dashboard/state/client-context.js';
import { SheetsV2 } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js';
import { disposeHttpRouteHarness, harness } from '../../../../support/helpers/backend/http-route-harness.js';

afterEach(disposeHttpRouteHarness);

const BASE = '/api/v1/workbooks';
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
  let gate: { path?: string; wait: Promise<void>; served: Request[] } | undefined;
  const client = createDashboardClient({ baseUrl: 'http://localhost', fetchImpl: async (url, init) => {
    const { pathname: path } = new URL(url);
    const method = init?.method ?? 'GET';
    const request = { path, method, signal: init?.signal };
    sent.push(request);
    const held = gate && (gate.path === undefined || gate.path === path) ? gate : undefined;
    const response = await app.request(url, { ...init,
      signal: undefined, headers: { ...Object.fromEntries(new Headers(init?.headers)), host: 'localhost', origin: 'http://localhost' },
    });
    await held?.wait;
    held?.served.push(request);
    return response;
  } });
  const first = await client.workbookCreate(workbook('First fixture.xlsx', 'First sample row'));
  const second = await client.workbookCreate(workbook('Second fixture.xlsx', 'Second sample row'));
  sent.length = 0;
  return { client, sent, first, second, stored: () => database.authority.workbooks.read(first.libraryId), hold(path?: string) {
    assert.equal(gate, undefined);
    const held = Promise.withResolvers<void>();
    const heldGate = { path, wait: held.promise, served: [] as Request[] };
    gate = heldGate;
    return {
      served: heldGate.served,
      detach: () => { if (gate === heldGate) gate = undefined; },
      release: () => act(async () => { held.resolve(); await held.promise; }),
    };
  } };
}

async function withSpreadsheetView(run: (world: Awaited<ReturnType<typeof visibilityTransport>> & {
  host: HTMLElement; mount: (shown: boolean) => Promise<void>; show: ReturnType<typeof visibilityControl>['show'];
}) => Promise<void>) {
  const transport = await visibilityTransport();
  using visibility = visibilityControl();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const mount = (shown: boolean) => act(async () => {
    const children = createElement(DashboardAccessContext.Provider, { value: 'installed' }, createElement(ToastProvider, null,
      createElement(TooltipProvider, null, shown ? createElement(SheetsV2) : null)));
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

it('parks hidden spreadsheet library reads and discards the pending group when Settings closes', () =>
  withSpreadsheetView(async ({ host, sent, mount, show, hold }) => {
    const first = hold();
    await mount(true);
    heading(host, 'Spreadsheets');
    assert.deepEqual(sent, []);
    await show('visible');
    assert.deepEqual(sent.map(request => request.path).sort(), catalogReads);
    const hidden = sent.slice();
    await show('hidden');
    assert.ok(hidden.every(request => request.signal?.aborted));
    first.detach();
    const closing = hold();
    await show('visible');
    assert.deepEqual(sent.slice(4).map(request => request.path).sort(), catalogReads);
    await mount(false);
    assert.ok(sent.slice(4).every(request => request.signal?.aborted));
    assert.equal(host.querySelector('section[aria-label="Spreadsheets"]'), null);
    closing.detach();
    await closing.release();
    await first.release();
    await vi.waitFor(() => assert.deepEqual(first.served, hidden));
    await vi.waitFor(() => assert.deepEqual(closing.served, sent.slice(4)));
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
    await vi.waitFor(() => assert.equal(button(host, 'Set up columns'), undefined));
    assert.equal(button(host, 'Reload columns'), undefined);
    assert.deepEqual(sent.slice(start + 2).map(request => request.path).sort(), catalogReads.filter(path => path !== `${BASE}/list`));
    await show('visible');
    assert.equal(sent.length, start + 5);
    assert.equal(stored()?.version, first.version + 1);
  }));
