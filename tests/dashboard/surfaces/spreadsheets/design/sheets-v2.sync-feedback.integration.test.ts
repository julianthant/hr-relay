// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement, useState } from 'react';
import { afterEach, it, vi } from 'vitest';
import { ViewNavigationContext, type ViewRoute } from '../../../../../src/dashboard/app/navigation/view-route-model.js';
import type { DashboardClient } from '../../../../../src/dashboard/client/index.js';
import { ToastProvider, TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';
import { DashboardAccessContext } from '../../../../../src/dashboard/state/client-context-model.js';
import { useWorkbookSession } from '../../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { SheetsV2 } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js';
import { sheetsStoryServer } from '../../../../support/fixtures/dashboard/spreadsheets-story-fixtures.js';
import { createDashboardAppMount } from '../../../../support/helpers/dashboard/dashboard-app-mount.js';
import { createRunJourneyWorld } from '../../../../support/helpers/dashboard/run-journey-world.js';

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();
afterEach(async () => {
  await screen.dispose();
  await world.cleanup();
}, 60_000);

function mount(client: DashboardClient, spreadsheet?: string, access: 'installed' | 'sample' = 'installed') {
  function Library() {
    const [view, setView] = useState<ViewRoute>({ spreadsheet });
    const adapter = useWorkbookSession(client);
    return createElement(ViewNavigationContext.Provider, { value: {
      view, start: false, setStart: () => undefined, update: patch => setView(current => ({ ...current, ...patch })),
    } }, createElement(SheetsV2), createElement('button', { onClick: () => void adapter.refreshCatalog() }, 'Refresh catalog'));
  }
  return screen.mountSurface(client, createElement(DashboardAccessContext.Provider, { value: access },
    createElement(ToastProvider, { hold: true, children: createElement(TooltipProvider, null, createElement(Library)) })));
}

const status = () => document.querySelector<HTMLElement>('[data-sheet][role="group"] header [data-sync]');
const notifications = () => [...document.querySelectorAll('[data-slot="toast"]:not([data-ending-style])')]
  .map(node => node.querySelector('[data-slot="toast-title"]')?.textContent);
const named = (name: string) => [...document.querySelectorAll<HTMLElement>('button, [role="menuitem"]')].find(node => node.textContent?.trim() === name);
async function click(node: HTMLElement | null | undefined) {
  assert.ok(node);
  await act(async () => { node.click(); });
}
async function sync(name: string, item = 'Retry sync') {
  await click(document.querySelector<HTMLButtonElement>(`button[aria-label="Actions for ${name}"]`));
  await click(named(item));
}
function failed() {
  const line = status();
  assert.ok(line);
  assert.equal(line.textContent, 'Sync failed');
  assert.equal(line.getAttribute('role'), 'status');
  assert.equal(line.getAttribute('aria-label'), 'Sync failed');
  assert.equal(line.tabIndex, 0);
}

it('shows a direct read-only failure and follows external running and recovery without replaying alerts', async () => {
  const { client, actions } = sheetsStoryServer();
  const catalog = await client.workbookCatalog();
  const previous = catalog.find(entry => entry.libraryId === 'linked')?.sync;
  assert.ok(previous?.lastFinishedAt);
  let current = previous;
  const served = { ...client, workbookCatalog: async () => catalog.map(entry => entry.libraryId === 'linked' ? { ...entry, sync: current } : entry) };
  await mount(served, 'linked', 'sample');
  failed();
  assert.ok(document.querySelector('[aria-label="Preview"]'));
  assert.ok(!document.querySelector('button[aria-label^="Actions for"]'));
  assert.deepEqual(notifications(), []);
  current = { ...previous, state: 'running' };
  await click(named('Refresh catalog'));
  assert.equal(status()?.textContent, 'Syncing…');
  current = { ...previous, lastFailureCode: 'WORKBOOK_VERSION_CONFLICT' };
  await click(named('Refresh catalog'));
  failed();
  await act(async () => { status()?.focus(); });
  await vi.waitFor(() => assert.match(document.querySelector('[role="tooltip"]')?.textContent ?? '', /Workbook changed, sync again/u));
  current = { state: 'idle', lastResult: 'ok', lastFinishedAt: previous.lastFinishedAt };
  await click(named('Refresh catalog'));
  assert.equal(status()?.dataset.sync, 'ok');
  assert.deepEqual(notifications(), []);
  assert.deepEqual(actions, []);
});

it('keeps one result per sheet through equal refusals, Back, reopen and successful retry', async () => {
  const options: { sync?: 'fail' } = { sync: 'fail' };
  const { client, actions } = sheetsStoryServer(options);
  await mount(client, 'linked');
  const remedy = 'Choose a supported workbook';
  await sync('Hiring tracker.xlsx');
  assert.deepEqual(notifications(), [remedy]);
  await click(named('Spreadsheets'));
  await sync('Department roster.xlsx', 'Sync now');
  assert.deepEqual(notifications(), [remedy, remedy]);
  await click(document.querySelector<HTMLElement>('li[data-sheet="roster"]'));
  assert.ok(!status());
  await click(named('Spreadsheets'));
  await click(document.querySelector<HTMLElement>('li[data-sheet="linked"]'));
  failed();
  assert.deepEqual(notifications(), [remedy, remedy]);
  await sync('Hiring tracker.xlsx');
  assert.deepEqual(notifications(), [remedy, remedy]);
  delete options.sync;
  await sync('Hiring tracker.xlsx');
  assert.equal(status()?.dataset.sync, 'ok');
  assert.deepEqual(notifications().sort(), [remedy, 'Spreadsheet synced']);
  assert.deepEqual(actions.map(action => action.change.kind), ['sync', 'sync', 'sync', 'sync']);
});

it('keeps the failed status beside uncertain sync recovery and only reads the pending operation on Retry', async () => {
  const { client, actions } = sheetsStoryServer({ action: 'lost' });
  const served = { ...client };
  const reads = vi.spyOn(served, 'workbookLibraryActionStatus');
  await mount(served, 'linked');
  await sync('Hiring tracker.xlsx');
  failed();
  assert.match(document.querySelector('[data-notice]')?.textContent ?? '', /Save not confirmed/u);
  const before = reads.mock.calls.length;
  await click(document.querySelector<HTMLButtonElement>('[data-notice] button[aria-label="Retry"]'));
  assert.equal(reads.mock.calls.length, before + 1);
  assert.deepEqual(reads.mock.calls.at(-1), ['linked', actions[0].operationId]);
  assert.deepEqual(actions.map(action => action.change.kind), ['sync']);
  failed();
  assert.deepEqual(notifications(), []);
});

it('replaces only the same sheet refusal when Retry confirms a Sync, and none when Retry confirms a Pin', async () => {
  const options: { sync?: 'fail' } = { sync: 'fail' };
  const { client, actions } = sheetsStoryServer(options);
  const reply: { lost?: boolean; record?: Awaited<ReturnType<DashboardClient['workbookLibraryAction']>> } = {};
  await mount({
    ...client,
    workbookLibraryAction: async (...args) => {
      const record = await client.workbookLibraryAction(...args);
      if (!reply.lost) return record;
      reply.record = record;
      throw new TypeError('Failed to fetch');
    },
    workbookLibraryActionStatus: async (...args) => reply.record && !reply.lost
      ? { state: 'recorded', record: reply.record }
      : client.workbookLibraryActionStatus(...args),
  });
  const remedy = 'Choose a supported workbook';
  const retry = () => document.querySelector<HTMLButtonElement>('li[data-sheet="linked"] [data-notice] button[aria-label="Retry"]');
  async function confirmLost(send: () => Promise<void>) {
    reply.lost = true;
    await send();
    await vi.waitFor(() => assert.ok(retry()));
    reply.lost = false;
    await click(retry());
    await vi.waitFor(() => assert.ok(!retry()));
    reply.record = undefined;
  }
  await sync('Hiring tracker.xlsx');
  await sync('Department roster.xlsx', 'Sync now');
  assert.deepEqual(notifications(), [remedy, remedy]);
  await confirmLost(() => click(document.querySelector<HTMLElement>('button[aria-label="Pin Hiring tracker.xlsx"]')));
  await vi.waitFor(() => assert.deepEqual(notifications().sort(), ['Change confirmed', remedy, remedy]));
  delete options.sync;
  await confirmLost(() => sync('Hiring tracker.xlsx'));
  await vi.waitFor(() => assert.deepEqual(notifications().sort(), ['Change confirmed', 'Change confirmed', remedy]));
  const alert = () => document.querySelector('[data-slot="toast"][role="alert"]:not([data-ending-style])');
  const kept = alert();
  options.sync = 'fail';
  await sync('Department roster.xlsx', 'Sync now');
  await vi.waitFor(() => assert.ok(alert() && alert() !== kept));
  assert.deepEqual(notifications().sort(), ['Change confirmed', 'Change confirmed', remedy]);
  assert.deepEqual(actions.map(action => action.change.kind), ['sync', 'sync', 'pin', 'sync', 'sync']);
});

it('reports one refused sync after navigation and shows the stored failure to a new observer without another alert', async () => {
  const relay = await world.open();
  const { client } = relay;
  await client.readProfileSession();
  const { libraryId, expectedVersion } = await relay.importSpreadsheet({ name: 'Local.xlsx', sheet: 'Roster', fields: ['eid'], rows: [['10000001']] });
  const entry = (await client.workbookCatalog()).find(item => item.libraryId === libraryId);
  assert.ok(entry);
  await client.workbookLibraryAction(libraryId, { operationId: 'link', expectedVersion, expectedRevision: entry.state.revision,
    change: { kind: 'link', url: 'https://sharepoint.com/Local.xlsx?view=1' } });
  const release = Promise.withResolvers<void>();
  const send = vi.fn<DashboardClient['workbookLibraryAction']>(async (...args) => {
    await release.promise;
    return client.workbookLibraryAction(...args);
  });
  await mount({ ...client, workbookLibraryAction: send });
  const row = () => document.querySelector<HTMLElement>(`li[data-sheet="${libraryId}"]`);
  await click(await relay.waitFor(row, 'the linked library row'));
  await relay.waitFor(() => document.querySelector('[aria-label="Preview"]'), 'the linked workbook');
  assert.equal(status()?.dataset.sync, 'never');
  await sync('Local.xlsx', 'Sync now');
  await click(named('Spreadsheets'));
  assert.ok(row());
  assert.equal(send.mock.calls.length, 1);
  release.resolve();
  await relay.waitFor(() => notifications()[0], 'the sync refusal');
  assert.deepEqual(notifications(), ['Choose a direct workbook link']);
  assert.equal(send.mock.calls.length, 1);
  const [id, action] = send.mock.calls[0];
  assert.equal(id, libraryId);
  assert.deepEqual(action.change, { kind: 'sync' });
  assert.equal((await client.workbookLibraryActionStatus(id, action.operationId)).state, 'absent');
  const stored = (await client.workbookCatalog()).find(item => item.libraryId === id);
  assert.equal(stored?.sync?.lastResult, 'failed');
  assert.equal(stored?.sync?.lastFailureCode, 'SHAREPOINT_LINK_UNSUPPORTED');
  assert.deepEqual(await relay.spreadsheetRows(id), [['10000001']]);
  assert.equal(relay.stored.writeIntents(), 0);
  await click(row());
  await relay.waitFor(() => document.querySelector('[aria-label="Preview"]'), 'the reopened workbook');
  failed();
  assert.deepEqual(notifications(), ['Choose a direct workbook link']);
  const alert = () => document.querySelector('[data-slot="toast"][role="alert"]:not([data-ending-style])');
  const first = alert();
  assert.ok(first);
  await sync('Local.xlsx');
  await relay.waitFor(() => {
    const next = alert();
    return next && next !== first ? next : undefined;
  }, 'the repeat refusal while the workbook stays open');
  assert.equal(send.mock.calls.length, 2);
  assert.notEqual(send.mock.calls[1][1].operationId, action.operationId);
  assert.deepEqual(notifications(), ['Choose a direct workbook link']);
  failed();
  await screen.dispose();
  await mount(client, id, 'sample');
  await relay.waitFor(() => document.querySelector('[aria-label="Preview"]'), 'the read-only workbook');
  failed();
  assert.deepEqual(notifications(), []);
}, 180_000);
