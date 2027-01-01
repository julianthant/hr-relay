// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement, useState } from 'react';
import { afterEach, it, vi } from 'vitest';
import { ViewNavigationContext, type ViewRoute } from '../../../../../src/dashboard/app/navigation/view-route-model.js';
import { DashboardClientError } from '../../../../../src/dashboard/client/errors.js';
import type { DashboardClient } from '../../../../../src/dashboard/client/index.js';
import { ToastProvider, TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';
import { DashboardAccessContext } from '../../../../../src/dashboard/state/client-context-model.js';
import { useWorkbookSession } from '../../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { newEditableWorkbook } from '../../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-editor-model.js';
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

async function mount(client: DashboardClient, spreadsheet?: string, access: 'installed' | 'sample' = 'installed') {
  let select: ((id: string, nextAccess?: typeof access) => void) | undefined;
  function Library() {
    const [view, setView] = useState<ViewRoute>({ spreadsheet });
    const [mode, setMode] = useState(access);
    select = (id, nextAccess = mode) => {
      setMode(nextAccess);
      setView(current => ({ ...current, spreadsheet: id }));
    };
    const adapter = useWorkbookSession(client);
    return createElement(DashboardAccessContext.Provider, { value: mode }, createElement(ViewNavigationContext.Provider, { value: {
      view, start: false, setStart: () => undefined, update: patch => setView(current => ({ ...current, ...patch })),
    } }, createElement(SheetsV2), createElement('button', { onClick: () => void adapter.refreshCatalog() }, 'Refresh catalog'),
      createElement('button', { onClick: () => void adapter.list() }, 'Refresh list')));
  }
  await screen.mountSurface(client, createElement(ToastProvider, { hold: true, children: createElement(TooltipProvider, null, createElement(Library)) }));
  return (id: string, nextAccess?: typeof access) => act(async () => {
    assert.ok(select);
    select(id, nextAccess);
  });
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

const field = (name: string) => document.querySelector<HTMLElement>(`button[aria-label="${name}"]`);
type Journey = Awaited<ReturnType<typeof world.open>>;
async function chooseMapping({ waitFor }: Journey, name: string, choice = 'None') {
  await click(await waitFor(() => field(name), name));
  await click(await waitFor(() => [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
    .find(item => item.textContent?.trim() === choice || item.querySelector('span.whitespace-nowrap')?.textContent === choice), choice));
}

it.each(['switch', 'revisit'])('keeps a queued mapping unsaved after a workbook %s during the first save', async change => {
  const relay = await world.open();
  const { client } = relay;
  await client.readProfileSession();
  const { libraryId, expectedVersion } = await relay.importSpreadsheet({
    name: 'First.xlsx', sheet: 'Roster', fields: ['eid', 'fullName'], rows: [['10000001', 'Example, Robin']],
  });
  const other = await relay.importSpreadsheet({ name: 'Second.xlsx', sheet: 'Roster', fields: ['eid'], rows: [['10000002']] });
  const gate = Promise.withResolvers<void>();
  const save = vi.fn<DashboardClient['workbookSave']>(async (...args) => {
    const saved = await client.workbookSave(...args);
    await gate.promise;
    return saved;
  });
  const select = await mount({ ...client, workbookSave: save }, libraryId);
  await chooseMapping(relay, 'Employee ID column, eid');
  await relay.waitFor(() => save.mock.calls[0], 'the first save');
  await chooseMapping(relay, 'Legal name column, fullName');
  await select(other.libraryId);
  await relay.waitFor(() => document.querySelector('[role="group"][aria-label="Second.xlsx"] [data-mapping-field]'), 'the other workbook');
  if (change === 'revisit') await select(libraryId);
  await click(named('Spreadsheets'));
  await act(async () => gate.resolve());
  if (change === 'switch') {
    await click(await relay.waitFor(() => document.querySelector<HTMLElement>(`li[data-sheet="${libraryId}"]`), 'the first workbook row'));
    await relay.waitFor(() => document.querySelector('[role="group"][aria-label="First.xlsx"]'), 'the reopened workbook');
    await click(named('Spreadsheets'));
  }
  await relay.waitFor(() => named('Discard edits') ?? document.querySelector('li[data-sheet]'), 'the queued edits to settle');
  const stored = await client.workbookOpen(libraryId);
  assert.deepEqual(save.mock.calls, [[libraryId, expectedVersion, stored.workbook]]);
  assert.equal(stored.version, expectedVersion + 1);
  assert.deepEqual(stored.workbook.sheets[0].columnBindings?.map(binding => binding.fieldId), [null, 'fullName']);
  assert.ok(named('Discard edits'));
  assert.match(document.querySelector('[data-column-save]')?.textContent ?? '', /Unsaved column changes/u);
  assert.ok(field('Legal name column, not mapped'));
  assert.equal((await client.workbookOpen(other.libraryId)).version, other.expectedVersion);
  assert.deepEqual(notifications(), []);
}, 180_000);

it.each([
  { outcome: 'conflict', alert: 'Changed elsewhere, reopen this spreadsheet' },
  { outcome: 'omission', alert: 'The library changed, reopen this spreadsheet' },
  { outcome: 'catalog omission', alert: 'Save refused for Roster.xlsx, reopen it' },
  { outcome: 'late list', alert: 'The library changed, reopen this spreadsheet' },
  { outcome: 'lost reply', alert: 'Later column changes are still unsaved' },
])('keeps the second mapping unsaved with one alert after a $outcome during the first save', async ({ outcome, alert }) => {
  const relay = await world.open();
  const { client } = relay;
  await client.readProfileSession();
  const { libraryId, expectedVersion } = await relay.importSpreadsheet({
    name: 'Roster.xlsx', sheet: 'Roster', fields: ['eid', 'fullName'], rows: [['10000001', 'Example, Robin']],
  });
  const initial = await client.workbookOpen(libraryId);
  const before = await client.workbookList();
  const reply = Promise.withResolvers<void>();
  const list = Promise.withResolvers<typeof before>();
  const served = { ...client };
  const save = vi.spyOn(served, 'workbookSave').mockImplementationOnce(async (...args) => {
    if (outcome === 'conflict') {
      await reply.promise;
      return client.workbookSave(...args);
    }
    const stored = await client.workbookSave(...args);
    await reply.promise;
    if (outcome === 'lost reply') throw new Error('Synthetic lost reply');
    return stored;
  });
  const read = vi.spyOn(served, 'workbookOpen');
  const summaries = vi.spyOn(served, 'workbookList');
  const copy = vi.spyOn(served, 'workbookCopyMapping');
  summaries.mockResolvedValueOnce(before);
  await mount(served, libraryId);
  await chooseMapping(relay, 'Employee ID column, eid');
  await relay.waitFor(() => save.mock.calls[0], 'the first mapping save');
  await chooseMapping(relay, 'Legal name column, fullName');
  if (outcome === 'conflict') await client.workbookSave(libraryId, expectedVersion, initial.workbook);
  if (outcome === 'omission' || outcome === 'late list') {
    summaries.mockReturnValueOnce(list.promise);
    await click(named('Refresh list'));
    if (outcome === 'omission') await act(async () => list.resolve([]));
  }
  if (outcome === 'catalog omission') {
    assert.ok(document.querySelector('[role="group"][aria-label="Roster.xlsx"]'));
    vi.spyOn(served, 'workbookCatalog').mockResolvedValueOnce([]);
    const compatibility = await client.workbookCompatibility();
    vi.spyOn(served, 'workbookCompatibility').mockResolvedValueOnce({ ...compatibility, libraries: [] });
    await click(named('Refresh catalog'));
    await relay.waitFor(() => !document.querySelector('[data-sheet][role="group"]') || undefined, 'the catalog omission');
    assert.deepEqual(notifications(), []);
  }
  await act(async () => reply.resolve());
  if (outcome === 'late list') {
    await relay.waitFor(() => read.mock.calls[1], 'the first save readback');
    await act(async () => { await read.mock.results[1].value; });
    await act(async () => list.resolve(before));
  }
  await relay.waitFor(() => notifications()[0], 'the mapping alert');
  if (outcome === 'catalog omission') {
    await click(named('Refresh catalog'));
    await relay.waitFor(() => field('Legal name column, not mapped'), 'the retained mapping after catalog refresh');
  }
  assert.deepEqual(notifications(), [alert]);
  assert.ok(field('Legal name column, not mapped'));
  assert.match(document.querySelector('[data-column-save]')?.textContent ?? '', /Unsaved column changes|Columns not saved/u);
  const stored = await client.workbookOpen(libraryId);
  assert.equal(stored.version, expectedVersion + 1);
  assert.deepEqual(stored.workbook.sheets[0].columnBindings?.map(binding => binding.fieldId), [outcome === 'conflict' ? 'eid' : null, 'fullName']);
  assert.equal(save.mock.calls.length, 1);
  assert.deepEqual(save.mock.calls[0].slice(0, 2), [libraryId, expectedVersion]);
  assert.deepEqual(copy.mock.calls, []);
}, 180_000);

it.each(['Reload columns', 'queued edit'])('keeps the dispatch list through %s and accepts a fresh successor list', async recovery => {
  const relay = await world.open();
  const { client } = relay;
  await client.readProfileSession();
  const { libraryId, expectedVersion } = await relay.importSpreadsheet({
    name: 'Recovery.xlsx', sheet: 'Roster', fields: ['eid', 'fullName'], rows: [['10000001', 'Example, Robin']],
  });
  const before = await client.workbookList();
  const release = Promise.withResolvers<void>();
  const served = { ...client };
  const list = vi.spyOn(served, 'workbookList').mockResolvedValueOnce(before).mockResolvedValueOnce(before);
  const read = vi.spyOn(served, 'workbookOpen');
  const save = vi.spyOn(served, 'workbookSave').mockImplementationOnce(async (...args) => {
    const written = await client.workbookSave(...args);
    await release.promise;
    return written;
  });
  await mount(served, libraryId);
  await chooseMapping(relay, 'Employee ID column, eid');
  await relay.waitFor(() => save.mock.calls[0], 'the first save');
  if (recovery === 'queued edit') await chooseMapping(relay, 'Legal name column, fullName');
  await click(named('Refresh list'));
  assert.equal(list.mock.calls.length, 2);
  read.mockRejectedValueOnce(new Error('Synthetic readback failure'));
  await act(async () => release.resolve());
  if (recovery === 'Reload columns') await click(await relay.waitFor(() => named(recovery), recovery));
  const result = recovery === 'queued edit' ? 'Later column changes are still unsaved' : 'Column save confirmed';
  await relay.waitFor(() => notifications().find(title => title === result), result);
  const successor = await client.workbookOpen(libraryId);
  assert.equal(successor.version, expectedVersion + 1);
  assert.deepEqual(successor.workbook.sheets[0].columnBindings?.map(binding => binding.fieldId), [null, 'fullName']);
  assert.deepEqual(save.mock.calls, [[libraryId, expectedVersion, successor.workbook]]);
  assert.equal(read.mock.calls.length, 3);
  await chooseMapping(relay, 'Employee ID column, not mapped', 'eid');
  const held = 'The library changed, reopen this spreadsheet';
  await relay.waitFor(() => notifications().find(title => title === held), held);
  assert.equal(save.mock.calls.length, 1);
  assert.deepEqual(await client.workbookOpen(libraryId), successor);
  await click(named('Refresh list'));
  assert.equal(list.mock.calls.length, 3);
  const name = recovery === 'queued edit' ? 'Legal name column, not mapped' : 'Legal name column, fullName';
  await chooseMapping(relay, name, recovery === 'queued edit' ? 'fullName' : 'None');
  await relay.waitFor(() => read.mock.calls[3], 'the new save readback');
  await act(async () => { await read.mock.results[3].value; });
  await relay.waitFor(() => document.querySelector('aside[aria-label="Columns"]')?.textContent?.includes('Saving') === false
    && !document.querySelector('[data-column-save]') || undefined, 'the fresh save to settle');
  const stored = await client.workbookOpen(libraryId);
  assert.equal(stored.version, expectedVersion + 2);
  assert.deepEqual(save.mock.calls[1], [libraryId, successor.version, stored.workbook]);
  assert.equal(save.mock.calls.length, 2);
  assert.deepEqual(stored.workbook.sheets[0].columnBindings?.map(binding => binding.fieldId), ['eid', recovery === 'queued edit' ? 'fullName' : null]);
}, 180_000);

function twoSheets() {
  const document = newEditableWorkbook();
  const first = document.sheets[0];
  const second = { ...first, id: 'sheet-2', name: 'Sheet 2',
    columnBindings: first.columnBindings?.map(binding => ({ ...binding, id: `second-${binding.id}`, fieldId: null, basis: 'unmapped' as const })) };
  return { ...document, sheets: [first, second] };
}

type SentRefusalChange = 'current' | 'switch' | 'return' | 'edit' | 'sample';

function assertPendingCopy() {
  assert.match(document.querySelector('aside[aria-label="Columns"]')?.textContent ?? '', /Saving/u);
  assert.equal(document.querySelector('[data-mapping-field]'), null);
  assert.ok(named('Use for all 2 worksheets')?.matches(':disabled'));
}

function assertRefusedMapping(command: 'save' | 'copy', change: SentRefusalChange) {
  if (change === 'edit') {
    assert.ok(field('Legal name column, not mapped'));
    assert.match(document.querySelector('[data-column-save]')?.textContent ?? '', /Columns not saved/u);
  }
  if (command === 'copy' && (change === 'current' || change === 'return')) {
    assert.ok(field('Legal name column, Name'));
    assert.ok(named('Use for all 2 worksheets')?.matches(':enabled'));
    assert.equal(document.querySelector('[data-column-save]'), null);
  }
}

async function sentRefusal(command: 'save' | 'copy', change: SentRefusalChange, alerts: string[]) {
  const relay = await world.open();
  const { client } = relay;
  await client.readProfileSession();
  const original = await client.workbookCreate(twoSheets());
  const other = await client.workbookCreate({ ...newEditableWorkbook(), name: 'Other.xlsx' });
  let received: unknown;
  const release = Promise.withResolvers<void>();
  const served = { ...client };
  const catalog = vi.spyOn(served, 'workbookCatalog');
  const display = (name: string) => async () => (await client.workbookCatalog()).map(entry =>
    entry.libraryId === original.libraryId ? { ...entry, name } : entry);
  catalog.mockImplementation(display('First.xlsx'));
  const hold = async (request: Promise<typeof original>) => {
    try {
      return await request;
    } catch (error) {
      received = error;
      await release.promise;
      throw error;
    }
  };
  const save = vi.spyOn(served, 'workbookSave').mockImplementationOnce((...args) => hold(client.workbookSave(...args)));
  const copy = vi.spyOn(served, 'workbookCopyMapping').mockImplementationOnce((...args) => hold(client.workbookCopyMapping(...args)));
  const select = await mount(served, original.libraryId);
  await relay.waitFor(() => document.querySelector('[role="group"][aria-label="First.xlsx"] [data-mapping-field]'), 'the original workbook');
  const newer = await client.workbookSave(original.libraryId, original.version, original.workbook);
  if (command === 'save') {
    await chooseMapping(relay, 'Employee ID column, Employee ID');
    await relay.waitFor(() => save.mock.calls[0], 'the sent save');
  } else {
    assert.ok(field('Legal name column, Name'));
    await click(await relay.waitFor(() => named('Use for all 2 worksheets'), 'the copy control'));
    await relay.waitFor(() => copy.mock.calls[0], 'the sent copy');
  }
  const refusal = await relay.waitFor(() => received, 'the real client refusal');
  assert.ok(refusal instanceof DashboardClientError);
  assert.equal(refusal.kind, 'http');
  assert.equal(refusal.code, 'WORKBOOK_VERSION_CONFLICT');
  assert.deepEqual(notifications(), []);
  if (command === 'save') await chooseMapping(relay, 'Legal name column, Name');
  else assertPendingCopy();
  if (change !== 'current') {
    await select(other.libraryId, change === 'sample' ? 'sample' : 'installed');
    await relay.waitFor(() => document.querySelector('[role="group"][aria-label="Other.xlsx"] [aria-label="Preview"]'), 'the other workbook');
  }
  if (change === 'return' || change === 'edit') {
    catalog.mockImplementation(display('Renamed.xlsx'));
    await click(named('Refresh catalog'));
    await select(original.libraryId);
    await relay.waitFor(() => document.querySelector('[role="group"][aria-label="Renamed.xlsx"] [aria-label="Preview"]'), 'the renamed workbook');
    if (change === 'edit') {
      await chooseMapping(relay, 'Employee ID column, not mapped', 'Employee ID');
      assert.ok(field('Employee ID column, Employee ID'));
    }
    if (command === 'copy') assertPendingCopy();
  }
  if (change === 'sample' && command === 'copy') {
    await select(original.libraryId, 'sample');
    await relay.waitFor(() => document.querySelector('[role="group"][aria-label="First.xlsx"] [aria-label="Preview"]'), 'the original workbook in sample access');
    assert.equal(field('Legal name column, Name'), null);
    assert.equal(named('Use for all 2 worksheets'), undefined);
  }
  assert.deepEqual(notifications(), []);
  const sent = (command === 'save' ? save : copy).mock.results[0];
  assert.equal(sent.type, 'return');
  await act(async () => {
    release.resolve();
    await assert.rejects(sent.value, { code: 'WORKBOOK_VERSION_CONFLICT' });
  });
  assert.deepEqual(notifications(), alerts);
  assert.equal(document.querySelectorAll('[data-slot="toast"][role="alert"]:not([data-ending-style])').length, alerts.length);
  assert.equal(save.mock.calls.length, command === 'save' ? 1 : 0);
  assert.equal(copy.mock.calls.length, command === 'copy' ? 1 : 0);
  assert.deepEqual(await client.workbookOpen(original.libraryId), newer);
  assert.deepEqual(await client.workbookOpen(other.libraryId), other);
  assertRefusedMapping(command, change);
}

it.each([
  { command: 'save', change: 'switch', alerts: ['Save conflict for First.xlsx, reopen it'] },
  { command: 'copy', change: 'switch', alerts: ['Copy conflict for First.xlsx, reopen it'] },
  { command: 'save', change: 'return', alerts: ['Save conflict for First.xlsx, reopen it'] },
  { command: 'copy', change: 'return', alerts: ['Copy conflict for First.xlsx, reopen it'] },
  { command: 'save', change: 'edit', alerts: ['Save conflict for First.xlsx, reopen it'] },
  { command: 'copy', change: 'sample', alerts: [] },
] as const)('reports a sent $command refusal once for its original workbook after $change', async ({ command, change, alerts }) => {
  await sentRefusal(command, change, [...alerts]);
}, 180_000);

it('keeps a sent save refusal silent after switching to sample access with a queued edit', async () => {
  await sentRefusal('save', 'sample', []);
}, 180_000);

it('holds column pickers during a sent copy and reports one refusal on the current visit', async () => {
  await sentRefusal('copy', 'current', ['Changed elsewhere, reopen this spreadsheet']);
}, 180_000);

it.each(['save', 'copy'])('retires a %s waiting for a list on switch without dispatching or alerting', async command => {
  const relay = await world.open();
  const { client } = relay;
  await client.readProfileSession();
  const original = await client.workbookCreate(twoSheets());
  const other = await client.workbookCreate({ ...newEditableWorkbook(), name: 'Other.xlsx' });
  const before = await client.workbookList();
  const pending = Promise.withResolvers<typeof before>();
  const served = { ...client };
  const list = vi.spyOn(served, 'workbookList').mockResolvedValueOnce(before).mockReturnValueOnce(pending.promise);
  const save = vi.spyOn(served, 'workbookSave'), copy = vi.spyOn(served, 'workbookCopyMapping');
  const select = await mount(served, original.libraryId);
  const control = 'Use for all 2 worksheets';
  await relay.waitFor(() => named(control), 'the worksheet copy control');
  await click(named('Refresh list'));
  assert.equal(list.mock.calls.length, 2);
  if (command === 'save') await chooseMapping(relay, 'Employee ID column, Employee ID');
  else await click(named(control));
  await select(other.libraryId);
  await relay.waitFor(() => document.querySelector('[role="group"][aria-label="Other.xlsx"] [data-mapping-field]'), 'the other workbook');
  await act(async () => pending.resolve(before));
  assert.deepEqual(save.mock.calls, []);
  assert.deepEqual(copy.mock.calls, []);
  assert.deepEqual(notifications(), []);
  assert.deepEqual(await client.workbookOpen(original.libraryId), original);
  assert.deepEqual(await client.workbookOpen(other.libraryId), other);
  await select(original.libraryId);
  if (command === 'save') await relay.waitFor(() => field('Employee ID column, not mapped'), 'the unsaved mapping');
  else await relay.waitFor(() => named(control), 'the original copy control');
  assert.deepEqual(notifications(), []);
}, 180_000);

it('holds a worksheet copy when the list omits the workbook before its delayed open completes', async () => {
  const relay = await world.open();
  const { client } = relay;
  await client.readProfileSession();
  const original = await client.workbookCreate(twoSheets());
  const opened = Promise.withResolvers<typeof original>();
  const served = { ...client };
  const read = vi.spyOn(served, 'workbookOpen').mockReturnValueOnce(opened.promise);
  const summaries = vi.spyOn(served, 'workbookList').mockResolvedValueOnce(await client.workbookList());
  const copy = vi.spyOn(served, 'workbookCopyMapping');
  const save = vi.spyOn(served, 'workbookSave');
  await mount(served, original.libraryId);
  await relay.waitFor(() => read.mock.calls[0], 'the pending open');
  summaries.mockResolvedValueOnce([]);
  await click(named('Refresh list'));
  assert.equal(summaries.mock.calls.length, 2);
  await act(async () => opened.resolve(original));
  await click(await relay.waitFor(() => named('Use for all 2 worksheets'), 'the worksheet copy control'));
  await relay.waitFor(() => notifications()[0], 'the copy alert');
  assert.deepEqual(notifications(), ['The library changed, reopen this spreadsheet']);
  assert.deepEqual(copy.mock.calls, []);
  assert.deepEqual(save.mock.calls, []);
  assert.deepEqual(await client.workbookOpen(original.libraryId), original);
}, 180_000);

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
