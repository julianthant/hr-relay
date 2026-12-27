// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, it, vi } from 'vitest';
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

async function library() {
  const relay = await world.open();
  await relay.client.readProfileSession();
  const first = await relay.client.workbookCreate({ ...newEditableWorkbook(), name: 'First.xlsx' });
  const second = await relay.client.workbookCreate({ ...newEditableWorkbook(), name: 'Second.xlsx' });
  const ids = [first.libraryId, second.libraryId];
  const writes: string[] = [];
  const diagnostics: string[] = [];
  const reads: { id: string; signal: AbortSignal; reply: PromiseWithResolvers<Response>; served: Promise<Response> }[] = [];
  const client = createDashboardClient({ baseUrl: relay.origin, surface: () => 'settings', fetchImpl: (url, init) => {
    const path = new URL(url).pathname;
    const headers = new Headers(init?.headers);
    headers.set('origin', relay.origin);
    const method = init?.method ?? 'GET';
    if (path === '/api/v1/debug/errors') diagnostics.push(path);
    else if (method !== 'GET') writes.push(method + ' ' + path);
    const id = ids.find(key => path === '/api/v1/workbooks/' + encodeURIComponent(key));
    if (!id) return fetch(url, { ...init, headers });
    assert.ok(init?.signal);
    const reply = Promise.withResolvers<Response>();
    reads.push({ id, signal: init.signal, reply, served: fetch(url, { headers }) });
    return reply.promise;
  } });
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
    await act(async () => root?.render(createElement(StrictMode, null, createElement(DashboardClientProvider, { client, children: binding }))));
  }
  const adapter = () => {
    assert.ok(session);
    return session;
  };
  async function settled() {
    await relay.waitFor(() => !adapter().snapshot().catalogRefreshing && !adapter().snapshot().refreshing || undefined, 'catalog and list');
    assert.equal(adapter().snapshot().catalog.length, 2);
  }
  async function unchanged() {
    await Promise.all(reads.map(read => read.served));
    assert.deepEqual(writes, []);
    assert.deepEqual(relay.stored.runs(), []);
    assert.equal(relay.stored.writeIntents(), 0);
    assert.deepEqual(await relay.client.workbookOpen(first.libraryId), first);
    assert.deepEqual(await relay.client.workbookOpen(second.libraryId), second);
  }
  return { relay, adapter, select, settled, unchanged, reads, show, diagnostics, a: first.libraryId, b: second.libraryId };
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
  const { select, settled, reads, show, a, adapter, relay, unchanged } = await library();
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
