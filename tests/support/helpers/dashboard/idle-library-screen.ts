import assert from 'node:assert/strict';
import { act, createElement, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, vi } from 'vitest';
import { ViewNavigationContext } from '../../../../src/dashboard/app/navigation/view-route-model.js';
import { ToastProvider, TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { DashboardClientProvider } from '../../../../src/dashboard/state/client-context.js';
import { DashboardAccessContext, useDashboardClient, useDashboardCommandBinding } from '../../../../src/dashboard/state/client-context-model.js';
import { useLibrarySheets } from '../../../../src/dashboard/state/search-wiring-adapter.js';
import { useWorkbookSession } from '../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { freshLaunchDraft } from '../../../../src/dashboard/surfaces/run-start/run-launch-draft-model.js';
import { useRunStartSpreadsheets } from '../../../../src/dashboard/surfaces/run-start/run-start-spreadsheets-model.js';
import { useHubAssistant } from '../../../../src/dashboard/surfaces/shell/hub-assistant-model.js';
import { StartupLoading } from '../../../../src/dashboard/surfaces/shell/startup-loading.js';
import { SheetsV2 } from '../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js';
import { newEditableWorkbook } from '../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-editor-model.js';
import { FixtureCommandBinding } from './command-binding.js';
import { createRunJourneyWorld } from './run-journey-world.js';
import { libraryTraffic } from './idle-library-traffic.js';
import { dialogFixtures } from './run-start-dialog-fixtures.js';

const world = createRunJourneyWorld();
let root: Root | undefined;
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  window.history.replaceState(null, '', '/');
  await world.cleanup();
}, 60_000);

type View = { selected?: string; sheets?: boolean; search?: boolean; start?: boolean; sample?: boolean; nowIso?: string };
const workflow = { ...dialogFixtures().WORKFLOWS[0], workbookCheck: { id: 'reference-check', keyFieldId: 'eid' } } as const;
export const sheet = 'Library.xlsx';

function visibilityControl() {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  return (state: DocumentVisibilityState) => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event('visibilitychange'));
  };
}

export async function library(workbook = newEditableWorkbook()) {
  const relay = await world.open();
  await relay.client.readProfileSession();
  const saved = await relay.client.workbookCreate({ ...workbook, name: sheet });
  const net = libraryTraffic(relay.origin);
  await net.client.readProfileSession();
  const show = visibilityControl();
  window.history.replaceState(null, '', '/?settings=spreadsheets');
  root = createRoot(document.body.appendChild(document.createElement('div')));
  let session: ReturnType<typeof useWorkbookSession> | undefined;
  function Consumers({ sheets, search, start }: View) {
    const client = useDashboardClient();
    const epoch = useDashboardCommandBinding()?.authority.epoch;
    session = useWorkbookSession(client, epoch);
    useHubAssistant(() => {});
    const palette = useLibrarySheets(client, Boolean(search), epoch);
    const launch = useRunStartSpreadsheets(Boolean(start), [workflow], workflow.workflowId, freshLaunchDraft(workflow));
    return createElement('div', null, sheets && createElement(SheetsV2),
      search && createElement('output', { id: 'search' }, palette.unavailable ?? palette.sheets.map(item => item.name).join()),
      start && createElement('output', { id: 'launch' }, launch.library.compatibility?.libraries.length));
  }
  async function render(view: View) {
    const value = { view: { spreadsheet: view.selected ?? null }, start: false, setStart() {}, update() {} };
    const panel = createElement(ToastProvider, null, createElement(TooltipProvider, null, createElement(Consumers, view)));
    const children = createElement(ViewNavigationContext.Provider, { value }, panel);
    const binding = createElement(FixtureCommandBinding, { actorId: 'local-operator', nowIso: view.nowIso, children });
    const access = createElement(DashboardAccessContext.Provider, { value: view.sample ? 'sample' : 'installed' }, binding);
    const app = createElement(DashboardClientProvider, { client: net.client, children: createElement(StartupLoading, null, access) });
    await act(async () => root?.render(createElement(StrictMode, null, app)));
  }
  function adapter() {
    assert.ok(session);
    return session;
  }
  async function flush() {
    await act(async () => { await Promise.all(net.pending); });
  }
  async function verify(writes: string[] = [], other: string[] = [], errors: string[] = [], expected = saved) {
    await flush();
    assert.deepEqual(net.writes, writes);
    assert.deepEqual(net.other, other);
    assert.deepEqual(net.diagnostics.map(report => report.reason), errors);
    assert.deepEqual(relay.stored.runs(), []);
    assert.equal(relay.stored.writeIntents(), 0);
    assert.deepEqual(relay.stored.writeAttempts(), []);
    assert.deepEqual(await relay.client.workbookOpen(saved.libraryId), expected);
  }
  return { ...net, render, show, adapter, verify, relay, saved, flush };
}

export async function mappingLibrary() {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const workbook = newEditableWorkbook();
  const first = workbook.sheets[0];
  const second = { ...first, id: 'second', name: 'Second', rows: first.rows.map(row => ({ ...row, id: 'second-' + row.id })),
    columnBindings: first.columnBindings?.map(binding => ({ ...binding, id: 'second-' + binding.id, fieldId: null, basis: 'unmapped' as const })) };
  const h = await library({ ...workbook, sheets: [first, second] });
  const otherFile = await h.relay.client.workbookCreate({ ...workbook, name: 'Other.xlsx' });
  const view = { sheets: true, selected: h.saved.libraryId };
  return { ...h, view, otherFile, path: '/api/v1/workbooks/' + h.saved.libraryId };
}

export async function retainedMapping() {
  const h = await mappingLibrary();
  await h.render(h.view);
  await h.flush();
  h.check(1, 1);
  assert.ok(document.querySelector('button[aria-label="Employee ID column, Employee ID"]'));
  await h.render({});
  return h;
}

export async function clearColumn(label = 'Employee ID column, Employee ID') {
  const trigger = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  assert.ok(trigger);
  await act(async () => trigger.click());
  const none = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(item => item.textContent === 'None');
  assert.ok(none);
  await act(async () => none.click());
}

export async function applyMapping(operation: string, h: Awaited<ReturnType<typeof retainedMapping>>) {
  if (operation === 'edit') await clearColumn();
  else await h.relay.press(() => document, /^Use for all 2 worksheets$/u);
}

export async function queuedMapping(operation: string, loss: string) {
  const h = await retainedMapping();
  const a = h.otherFile.libraryId;
  const path = '/api/v1/workbooks/' + a;
  await h.render({ sheets: true, selected: a });
  await h.flush();
  h.refresh.pauseSave = true;
  await clearColumn();
  await h.relay.waitFor(() => h.writes.length || undefined, 'other mapping dispatched');
  const expected = h.adapter().draft(a)?.document;
  assert.deepEqual(h.writes, ['POST ' + path + '/save']);
  await h.render(h.view);
  await applyMapping(operation, h);
  assert.equal(h.adapter().draft(h.saved.libraryId)?.phase, operation === 'edit' ? 'edited' : 'saved');
  if (loss === 'removed') h.refresh.remove = h.saved.libraryId;
  else if (loss === 'compatibility') h.refresh.failFull = true;
  else h.refresh.fail = true;
  await act(async () => h.save.resolve());
  await h.relay.waitFor(() => h.adapter().draft(a)?.phase === 'saved' || undefined, 'first save settled');
  const stored = await h.relay.client.workbookOpen(a);
  assert.equal(stored.version, 2);
  assert.deepEqual(stored.workbook, expected);
  assert.deepEqual(h.adapter().draft(a)?.opened, stored);
  return { h, path };
}

export async function discoveryRace(order: string) {
  const cold = order === 'cold';
  const h = cold ? await mappingLibrary() : await retainedMapping();
  const other = h.otherFile.libraryId;
  const path = '/api/v1/workbooks/' + other;
  h.refresh.pauseList = order !== 'after';
  h.refresh.failList = !cold;
  h.refresh.pausePath = cold ? h.path : order === 'after' ? path : '';
  await h.render(cold ? h.view : { sheets: true, selected: other });
  await h.flush();
  const id = cold ? h.saved.libraryId : other;
  assert.equal(Boolean(h.adapter().draft(id)), order === 'before');
  assert.equal(Boolean(h.adapter().snapshot().error), order === 'after');
  const stored = cold ? await h.relay.client.workbookSave(id, 1, h.saved.workbook) : h.saved;
  await act(async () => h.list.resolve());
  await h.flush();
  await h.relay.waitFor(() => !h.adapter().snapshot().refreshing || undefined, 'discovery settled');
  assert.equal(Boolean(h.adapter().snapshot().error), !cold);
  if (cold) {
    assert.equal(stored.version, 2);
    assert.equal(h.adapter().snapshot().files.find(file => file.id === id)?.version, 2);
  }
  await act(async () => h.hold.resolve());
  await h.flush();
  assert.deepEqual(h.adapter().draft(id)?.opened, cold ? h.saved : h.otherFile);
  if (!cold) await h.render(h.view);
  assert.deepEqual(h.adapter().draft(h.saved.libraryId)?.opened, h.saved);
  h.refresh.failList = false;
  h.refresh.pauseList = false;
  h.refresh.pausePath = '';
  return { h, stored, reads: cold ? [h.path] : [h.path, path], errors: cold ? [] : ['operation-failed'] };
}

export async function recoverMapping(race: Awaited<ReturnType<typeof discoveryRace>>, operation: string, order: string) {
  const { h, stored, reads, errors } = race;
  const id = h.saved.libraryId;
  const cold = order === 'cold';
  h.check(cold ? 1 : 2, 1);
  await h.render({});
  if (cold) {
    assert.ok(h.adapter().close(id));
    reads.push(h.path);
  }
  await h.render(h.view);
  await h.flush();
  assert.deepEqual(h.adapter().draft(id)?.opened, stored);
  await h.verify([], reads, errors, stored);
  if (operation === 'edit' && !cold) await clearColumn('Legal name column, Name');
  else await applyMapping(operation, h);
  await h.relay.waitFor(() => h.adapter().draft(id)?.phase === 'saved' && h.adapter().draft(id)?.opened?.version === stored.version + 1 || undefined, 'fresh mapping');
  const latest = await h.relay.client.workbookOpen(id);
  assert.equal(latest.version, stored.version + 1);
  assert.deepEqual(h.adapter().draft(id)?.opened, latest);
  await h.verify(['POST ' + h.path + (operation === 'edit' ? '/save' : '/copy-mapping')], [...reads, h.path], errors, latest);
  h.check(cold ? 2 : 3, 2);
  assert.deepEqual(await h.relay.client.workbookOpen(h.otherFile.libraryId), h.otherFile);
}

export async function newerOpenMapping(operation: string) {
  const h = await mappingLibrary();
  const id = h.saved.libraryId;
  const draft = () => h.adapter().draft(id);
  h.refresh.pausePath = '/api/v1/workbooks/list';
  await h.render({ sheets: true });
  await h.flush();
  h.check(1, 1);
  assert.ok(h.adapter().snapshot().refreshing);
  assert.equal(draft(), undefined);
  const v2 = await h.relay.client.workbookSave(id, 1, h.saved.workbook);
  assert.equal(v2.version, 2);
  assert.equal(v2.createdAt, h.saved.createdAt);
  await h.render(h.view);
  await h.flush();
  assert.deepEqual(draft()?.opened, v2);
  assert.ok(h.adapter().snapshot().refreshing);
  h.refresh.pausePath = '';
  await act(async () => h.hold.resolve());
  await h.relay.waitFor(() => !h.adapter().snapshot().refreshing || undefined, 'older list settled');
  assert.deepEqual(draft()?.opened, v2);
  assert.ok(document.querySelector('button[aria-label="Employee ID column, Employee ID"]'));
  await h.verify([], [h.path], [], v2);
  h.check(1, 1);
  h.refresh.pauseList = true;
  await applyMapping(operation, h);
  await h.verify([], [h.path], [], v2);
  h.check(2, 1);
  assert.ok(h.adapter().snapshot().refreshing);
  await act(async () => h.list.resolve());
  await h.relay.waitFor(() => draft()?.opened?.version === 3 && draft()?.phase === 'saved' || undefined, 'mapping saved on this visit');
  const v3 = await h.relay.client.workbookOpen(id);
  const copy = operation === 'copy';
  assert.equal(v3.version, 3);
  assert.equal(v3.createdAt, v2.createdAt);
  assert.deepEqual(v3.workbook.sheets.map(item => item.columnBindings?.[1].fieldId), copy ? ['eid', 'eid'] : [null, null]);
  assert.deepEqual(draft()?.opened, v3);
  if (copy) assert.match(document.body.textContent ?? '', /Columns copied/u);
  else assert.ok(document.querySelector('button[aria-label="Employee ID column, not mapped"]'));
  assert.doesNotMatch(document.body.textContent ?? '', /library is not ready|Could not save the columns|Columns not copied/u);
  await h.verify(['POST ' + h.path + (copy ? '/copy-mapping' : '/save')], [h.path, h.path], [], v3);
  h.check(2, 2);
  assert.deepEqual(await h.relay.client.workbookOpen(h.otherFile.libraryId), h.otherFile);
}
