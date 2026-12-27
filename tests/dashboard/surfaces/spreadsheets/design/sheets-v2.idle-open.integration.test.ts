// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, it, vi } from 'vitest';
import { DashboardErrorReportSchema } from '../../../../../src/models/events/debug-report.js';
import { WorkbookLibraryActionResultSchema } from '../../../../../src/models/dashboard/workbook-library.js';
import { decodeSavedWorkbook } from '../../../../../src/models/dashboard/workbooks.js';
import { ViewNavigationContext } from '../../../../../src/dashboard/app/navigation/view-route-model.js';
import { createDashboardClient } from '../../../../../src/dashboard/client/index.js';
import { ToastProvider, TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';
import { DashboardClientProvider } from '../../../../../src/dashboard/state/client-context.js';
import { useWorkbookSession } from '../../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { SheetsV2 } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js';
import { newEditableWorkbook } from '../../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-editor-model.js';
import { FixtureCommandBinding } from '../../../../support/helpers/dashboard/command-binding.js';
import { createRunJourneyWorld } from '../../../../support/helpers/dashboard/run-journey-world.js';

const world = createRunJourneyWorld();
let root: Root | undefined;
async function unmount() {
  await act(async () => root?.unmount());
  root = undefined;
}
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await unmount();
  document.body.replaceChildren();
  await world.cleanup();
}, 60_000);

const detail = (id: string) => '/api/v1/workbooks/' + encodeURIComponent(id);

function requests(origin: string, ids: string[]) {
  const action = Promise.withResolvers<Response>();
  const release = Promise.withResolvers<void>();
  const statuses: string[] = [];
  const queries: string[] = [];
  const writes: string[] = [];
  const diagnostics: ReturnType<typeof DashboardErrorReportSchema.parse>[] = [];
  const reads: { id: string; signal: AbortSignal; reply: PromiseWithResolvers<Response>; served: Promise<Response> }[] = [];
  const create = () => createDashboardClient({ baseUrl: origin, surface: () => 'settings', fetchImpl: async (url, init) => {
    const { pathname, search } = new URL(url);
    const headers = new Headers(init?.headers);
    headers.set('origin', origin);
    const method = init?.method ?? 'GET';
    const route = method + ' ' + pathname + search;
    if (route === 'POST /api/v1/debug/errors') diagnostics.push(DashboardErrorReportSchema.parse(JSON.parse(String(init?.body))));
    else if (method !== 'GET') writes.push(route);
    if (route === 'POST ' + detail(ids[0]) + '/library-actions') {
      const response = await fetch(url, { ...init, headers });
      action.resolve(response.clone());
      await release.promise;
      return response;
    }
    if (method === 'GET' && pathname.includes('/library-actions/')) statuses.push(route);
    if (search && ids.some(key => pathname === detail(key))) queries.push(route);
    const id = ids.find(key => route === 'GET ' + detail(key));
    if (!id) return fetch(url, { ...init, headers });
    assert.ok(init?.signal);
    const reply = Promise.withResolvers<Response>();
    reads.push({ id, signal: init.signal, reply, served: fetch(url, { ...init, headers, signal: null }) });
    return reply.promise;
  } });
  return { create, reads, writes, diagnostics, action, release, statuses, queries };
}

async function library(strict = true) {
  const relay = await world.open();
  await relay.client.readProfileSession();
  const first = await relay.client.workbookCreate({ ...newEditableWorkbook(), name: 'First.xlsx' });
  const second = await relay.client.workbookCreate({ ...newEditableWorkbook(), name: 'Second.xlsx' });
  const ids = [first.libraryId, second.libraryId];
  const traffic = requests(relay.origin, ids);
  const { reads, writes, statuses, queries } = traffic;
  let client = traffic.create();
  await client.readProfileSession();
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const show = (state: DocumentVisibilityState) => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event('visibilitychange'));
  };
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  let session: ReturnType<typeof useWorkbookSession> | undefined;
  function Panel() {
    session = useWorkbookSession(client);
    return createElement(ToastProvider, null, createElement(TooltipProvider, null, createElement(SheetsV2)));
  }
  async function select(spreadsheet: string | null, nowIso?: string) {
    const value = { view: { spreadsheet }, start: false, setStart() {}, update() {} };
    const children = createElement(ViewNavigationContext.Provider, { value }, createElement(Panel));
    const binding = createElement(FixtureCommandBinding, { actorId: 'local-operator', nowIso, children });
    const app = createElement(DashboardClientProvider, { client, children: binding });
    await act(async () => root?.render(strict ? createElement(StrictMode, null, app) : app));
  }
  async function replaceClient() {
    client = traffic.create();
    await client.readProfileSession();
    await select(first.libraryId);
  }
  const adapter = () => {
    assert.ok(session);
    return session;
  };
  async function settled() {
    await relay.waitFor(() => !adapter().snapshot().catalogRefreshing && !adapter().snapshot().refreshing || undefined, 'catalog and list');
    assert.equal(adapter().snapshot().catalog.length, 2);
  }
  async function unchanged(expectedWrites: string[] = [], expectedFirst = first) {
    await Promise.all(reads.map(read => read.served));
    assert.deepEqual(writes, expectedWrites);
    assert.deepEqual(statuses, []);
    assert.deepEqual(queries, []);
    assert.deepEqual(relay.stored.runs(), []);
    assert.equal(relay.stored.writeIntents(), 0);
    assert.deepEqual(relay.stored.writeAttempts(), []);
    assert.deepEqual(await relay.client.workbookOpen(first.libraryId), expectedFirst);
    assert.deepEqual(await relay.client.workbookOpen(second.libraryId), second);
  }
  return { ...traffic, relay, adapter, select, replaceClient, settled, unchanged, show, a: first.libraryId, b: second.libraryId };
}

it('joins replay and retires held A B A opens on route, epoch and unmount', async () => {
  const { select, settled, reads, adapter, a, b, diagnostics, unchanged } = await library();
  await select(a);
  await settled();
  assert.deepEqual(reads.map(read => read.id), [a]);
  await select(b);
  await select(a);
  assert.deepEqual(reads.map(read => read.id), [a, b, a]);
  assert.deepEqual(reads.map(read => read.signal.aborted), [true, true, false]);
  await act(async () => {
    reads[0].reply.resolve(await reads[0].served);
    reads[1].reply.resolve(await reads[1].served);
  });
  assert.equal(adapter().snapshot().opening, a);
  assert.equal(adapter().draft(a), undefined);
  assert.equal(adapter().draft(b), undefined);
  await select(a, '2026-11-20T12:00:00.000Z');
  await settled();
  assert.deepEqual(reads.map(read => read.signal.aborted), [true, true, true, false]);
  await unmount();
  assert.equal(reads[3].signal.aborted, true);
  await act(async () => {
    reads[2].reply.resolve(await reads[2].served);
    reads[3].reply.resolve(await reads[3].served);
  });
  assert.equal(adapter().draft(a), undefined);
  assert.equal(adapter().snapshot().opening, undefined);
  assert.equal(adapter().snapshot().openFailure, undefined);
  assert.deepEqual(diagnostics, []);
  await unchanged();
}, 180_000);

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

it('pauses network and busy retries across hides without renewing the budget and opens on explicit Retry', async () => {
  const { select, settled, reads, show, a, adapter, relay, diagnostics, unchanged } = await library();
  show('hidden');
  await select(a);
  await settled();
  assert.equal(reads.length, 0);
  vi.useFakeTimers();
  await act(async () => show('visible'));
  assert.equal(reads.length, 1);
  reads[0].reply.reject(new TypeError('offline'));
  await advance(249);
  show('hidden');
  await advance(1);
  assert.equal(reads.length, 1);
  await act(async () => {
    show('visible');
    show('hidden');
  });
  assert.equal(reads.length, 1);
  await act(async () => show('visible'));
  assert.equal(reads.length, 2);
  reads[1].reply.resolve(Response.json({ state: 'error', code: 'DASHBOARD_READ_FAILED', message: 'busy', retryable: true }, { status: 503 }));
  await advance(249);
  assert.equal(reads.length, 2);
  show('hidden');
  await advance(250);
  assert.equal(reads.length, 2);
  await act(async () => show('visible'));
  assert.equal(reads.length, 3);
  await advance(9_999);
  assert.equal(reads[2].signal.aborted, false);
  await advance(1);
  assert.equal(reads[2].signal.aborted, true);
  assert.match(document.body.textContent ?? '', /Could not open this spreadsheet/u);
  vi.useRealTimers();
  await relay.press(() => document.body, /^Retry$/u);
  assert.deepEqual(reads.map(read => read.id), [a, a, a, a]);
  await act(async () => reads[3].reply.resolve(await reads[3].served));
  assert.deepEqual(diagnostics.map(({ route, code, reason }) => ({ route, code, reason })),
    [{ route: '/api/v1/workbooks', code: 'DASHBOARD_READ_FAILED', reason: 'read-deadline' }]);
  assert.ok(document.querySelector('section[aria-label="Preview"]'));
  assert.equal(adapter().draft(a)?.opened?.version, 1);
  assert.equal(adapter().snapshot().openFailure, undefined);
  await unchanged();
}, 180_000);

it('cancels backoff and hidden waits on close, discard, history, unmount and final page exit', async () => {
  const { select, settled, reads, show, a, b, adapter, diagnostics, unchanged } = await library();
  await select(a);
  await settled();
  vi.useFakeTimers();
  reads[0].reply.reject(new TypeError('offline'));
  await advance(1);
  const timers = vi.getTimerCount();
  await act(async () => { assert.equal(adapter().close(a), true); });
  assert.equal(vi.getTimerCount(), timers - 1);
  await select(b);
  reads[1].reply.reject(new TypeError('offline'));
  show('hidden');
  await advance(250);
  await act(async () => adapter().discard());
  assert.equal(adapter().snapshot().opening, undefined);
  await act(async () => show('visible'));
  await advance(250);
  assert.deepEqual(reads.map(read => read.id), [a, b]);
  show('hidden');
  await select(a);
  await select(null);
  await act(async () => show('visible'));
  assert.deepEqual(reads.map(read => read.id), [a, b]);
  await select(a);
  window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
  assert.equal(reads[2].signal.aborted, false);
  await act(async () => { window.dispatchEvent(new PageTransitionEvent('pagehide')); });
  assert.equal(reads[2].signal.aborted, true);
  assert.equal(adapter().snapshot().opening, undefined);
  await select(b);
  reads[3].reply.reject(new TypeError('offline'));
  show('hidden');
  await advance(250);
  await unmount();
  show('visible');
  await advance(10_000);
  vi.useRealTimers();
  assert.deepEqual(reads.map(read => read.id), [a, b, a, b]);
  assert.equal(adapter().snapshot().openFailure, undefined);
  assert.deepEqual(diagnostics, []);
  await unchanged();
}, 180_000);

it('retires the held workbook on same-ID client replacement before accepting the new reply', async () => {
  const { select, replaceClient, settled, reads, adapter, a, unchanged, diagnostics } = await library(false);
  await select(a);
  await settled();
  const old = adapter();
  await replaceClient();
  await settled();
  assert.deepEqual(reads.map(read => read.id), [a, a]);
  assert.deepEqual(reads.map(read => read.signal.aborted), [true, false]);
  await act(async () => reads[0].reply.resolve(await reads[0].served));
  assert.equal(old.draft(a), undefined);
  assert.equal(adapter().snapshot().opening, a);
  await act(async () => reads[1].reply.resolve(await reads[1].served));
  assert.ok(document.querySelector('section[aria-label="Preview"]'));
  assert.equal(adapter().draft(a)?.opened?.version, 1);
  assert.deepEqual(diagnostics, []);
  await unchanged();
}, 180_000);

async function pinAndLeave() {
  const panel = await library(false);
  const { select, settled, reads, a, b, relay, action } = panel;
  await select(a);
  await settled();
  await act(async () => reads[0].reply.resolve(await reads[0].served));
  await relay.press(() => document.body, /^Pin First\.xlsx$/u);
  const response = await action.promise;
  assert.equal(response.status, 200);
  const record = WorkbookLibraryActionResultSchema.parse(await response.json());
  assert.equal(record.libraryId, a);
  assert.deepEqual(record.action.change, { kind: 'pin' });
  assert.equal(record.action.expectedVersion, 1);
  await select(b);
  return { ...panel, record };
}

it.each(['held', 'refused'])('retains a %s selection while the previous workbook confirms its pin', async state => {
  const { settled, reads, adapter, a, b, relay, record, release, unchanged, diagnostics } = await pinAndLeave();
  if (state === 'refused') {
    await act(async () => reads[1].reply.resolve(Response.json({
      state: 'error', code: 'DASHBOARD_READ_FAILED', message: 'unavailable', retryable: false,
    }, { status: 503 })));
    assert.match(document.body.textContent ?? '', /Could not open this spreadsheet/u);
  }
  const failure = adapter().snapshot().openFailure;
  release.resolve();
  await relay.waitFor(() => reads[2], 'readback of pinned workbook');
  assert.deepEqual(reads.map(read => read.id), [a, b, a]);
  await act(async () => reads[2].reply.resolve(await reads[2].served));
  await settled();
  assert.equal(adapter().draft(a)?.opened?.version, 1);
  assert.equal(adapter().snapshot().catalog.find(entry => entry.libraryId === a)?.state.pinned, true);
  assert.deepEqual(adapter().snapshot().pendingLibraries, []);
  await act(async () => adapter().open(null));
  if (state === 'refused') {
    assert.equal(failure?.id, b);
    assert.equal(adapter().snapshot().openFailure === failure, true);
    await relay.press(() => document.body, /^Retry$/u);
    assert.deepEqual(reads.map(read => read.id), [a, b, a, b]);
  } else {
    assert.equal(reads[1].signal.aborted, false);
    assert.equal(adapter().snapshot().opening, b);
  }
  const selected = reads[state === 'held' ? 1 : 3];
  await act(async () => selected.reply.resolve(await selected.served));
  assert.ok(document.querySelector('section[aria-label="Preview"]'));
  assert.equal(adapter().draft(b)?.opened?.version, 1);
  assert.equal(adapter().snapshot().openFailure, undefined);
  assert.deepEqual(diagnostics.map(({ route, code, status, reason }) => [route, code, status, reason]),
    state === 'held' ? [] : [['/api/v1/workbooks', 'DASHBOARD_READ_FAILED', 503, 'operation-failed']]);
  assert.deepEqual(await relay.client.workbookLibraryActionStatus(a, record.action.operationId), { state: 'recorded', record });
  await unchanged(['POST ' + detail(a) + '/library-actions']);
}, 180_000);

it.each([
  ['ordinary first', 'refused'],
  ['panel first', 'refused'],
  ['ordinary first', 'opened'],
  ['panel first', 'opened'],
])('keeps the current A panel after a pin readback arrives %s with the panel %s', async (order, outcome) => {
  const { select, settled, reads, adapter, a, b, relay, record, release, unchanged, diagnostics, show } = await pinAndLeave();
  release.resolve();
  await relay.waitFor(() => reads[2], 'readback of pinned workbook');
  assert.deepEqual(reads.map(read => read.id), [a, b, a]);
  const older = await reads[2].served;
  const original = decodeSavedWorkbook(await older.clone().json());
  assert.equal(original.libraryId, a);
  assert.equal(original.version, 1);
  const latest = await relay.client.workbookSave(a, 1, original.workbook);
  assert.equal(latest.version, 2);
  await select(a);
  assert.deepEqual(reads.map(read => read.id), [a, b, a, a]);
  assert.equal(adapter().snapshot().opening, a);
  assert.equal(adapter().draft(a), undefined);
  const refused = outcome === 'refused';
  const current = refused ? Response.json({
    state: 'error', code: 'DASHBOARD_READ_FAILED', message: 'unavailable', retryable: false,
  }, { status: 503 }) : await reads[3].served;
  if (order === 'ordinary first') {
    await act(async () => reads[2].reply.resolve(older));
    await settled();
    assert.equal(adapter().draft(a), undefined);
    assert.equal(adapter().snapshot().opening, a);
    assert.equal(adapter().snapshot().openFailure, undefined);
    assert.ok(!document.querySelector('section[aria-label="Preview"]'));
  }
  await act(async () => reads[3].reply.resolve(current));
  const failure = adapter().snapshot().openFailure;
  assert.equal(failure?.id, refused ? a : undefined);
  assert.equal(adapter().draft(a)?.opened?.version, refused ? undefined : 2);
  if (order === 'panel first') await act(async () => reads[2].reply.resolve(older));
  await settled();
  await act(async () => reads[1].reply.resolve(await reads[1].served));
  await act(async () => show('hidden'));
  await act(async () => show('visible'));
  assert.deepEqual(reads.map(read => read.id), [a, b, a, a]);
  assert.equal(reads[1].signal.aborted, true);
  assert.equal(reads[2].signal.aborted, false);
  assert.equal(adapter().draft(b), undefined);
  assert.equal(adapter().snapshot().opening, undefined);
  assert.equal(adapter().snapshot().openFailure === failure, true);
  if (refused) {
    assert.equal(adapter().draft(a), undefined);
    assert.ok(!document.querySelector('section[aria-label="Preview"]'));
    assert.match(document.body.textContent ?? '', /Could not open this spreadsheet/u);
    await relay.press(() => document.body, /^Retry$/u);
    assert.deepEqual(reads.map(read => read.id), [a, b, a, a, a]);
    assert.equal(adapter().snapshot().opening, a);
    assert.equal(adapter().snapshot().openFailure, undefined);
    await act(async () => reads[4].reply.resolve(await reads[4].served));
  }
  assert.ok(document.querySelector('section[aria-label="Preview"]'));
  assert.ok(!document.querySelector('[data-open-failure]'));
  assert.deepEqual(adapter().draft(a)?.opened, latest);
  assert.equal(adapter().snapshot().openFailure, undefined);
  assert.equal(adapter().snapshot().opening, undefined);
  assert.deepEqual(adapter().snapshot().pendingLibraries, []);
  assert.equal(adapter().snapshot().catalog.find(entry => entry.libraryId === a)?.state.pinned, true);
  assert.deepEqual(reads.map(read => read.id), refused ? [a, b, a, a, a] : [a, b, a, a]);
  assert.deepEqual(diagnostics.map(({ route, code, status, reason }) => [route, code, status, reason]),
    refused ? [['/api/v1/workbooks', 'DASHBOARD_READ_FAILED', 503, 'operation-failed']] : []);
  assert.deepEqual(await relay.client.workbookLibraryActionStatus(a, record.action.operationId), { state: 'recorded', record });
  assert.deepEqual(await relay.client.workbookSaveState(a), { libraryId: a, version: 2, createdAt: latest.createdAt, hasQueuedOperation: false });
  await unchanged(['POST ' + detail(a) + '/library-actions'], latest);
}, 180_000);
