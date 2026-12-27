// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, it, vi } from 'vitest';
import { ViewNavigationContext } from '../../../../../src/dashboard/app/navigation/view-route-model.js';
import { ToastProvider, TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';
import { DashboardClientProvider } from '../../../../../src/dashboard/state/client-context.js';
import { DashboardAccessContext, useDashboardClient, useDashboardCommandBinding } from '../../../../../src/dashboard/state/client-context-model.js';
import { useLibrarySheets } from '../../../../../src/dashboard/state/search-wiring-adapter.js';
import { useWorkbookSession } from '../../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { freshLaunchDraft } from '../../../../../src/dashboard/surfaces/run-start/run-launch-draft-model.js';
import { useRunStartSpreadsheets } from '../../../../../src/dashboard/surfaces/run-start/run-start-spreadsheets-model.js';
import { useHubAssistant } from '../../../../../src/dashboard/surfaces/shell/hub-assistant-model.js';
import { StartupLoading } from '../../../../../src/dashboard/surfaces/shell/startup-loading.js';
import { SheetsV2 } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js';
import { createSpreadsheetChatRegistrationPort } from '../../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-chat-registration-model.js';
import { newEditableWorkbook } from '../../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-editor-model.js';
import { FixtureCommandBinding } from '../../../../support/helpers/dashboard/command-binding.js';
import { createRunJourneyWorld } from '../../../../support/helpers/dashboard/run-journey-world.js';
import { libraryTraffic, type Path } from '../../../../support/helpers/dashboard/idle-library-traffic.js';
import { dialogFixtures } from '../../../../support/helpers/dashboard/run-start-dialog-fixtures.js';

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
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const starting = () => Boolean(document.querySelector('[data-startup-loading]'));
const row = () => document.querySelector('[data-sheet]')?.getAttribute('aria-label');
const sheet = 'Library.xlsx';

async function library(workbook = newEditableWorkbook()) {
  const relay = await world.open();
  await relay.client.readProfileSession();
  const saved = await relay.client.workbookCreate({ ...workbook, name: sheet });
  const net = libraryTraffic(relay.origin);
  await net.client.readProfileSession();
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const show = (state: DocumentVisibilityState) => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event('visibilitychange'));
  };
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

it.each(['installed', 'sample'])('defers a hidden %s table through replay and reuses the successful catalogue', async mode => {
  const h = await library();
  const view = { sheets: true, sample: mode === 'sample' };
  h.show('hidden');
  await h.render(view);
  h.check(0, 0);
  assert.ok(starting());
  await act(async () => h.show('visible'));
  await h.flush();
  assert.equal(row(), sheet);
  assert.equal(starting(), false);
  assert.equal(Boolean(document.querySelector('[aria-label="Pin Library.xlsx"]')), !view.sample);
  await h.render({});
  await h.render(view);
  await h.flush();
  h.check(2, 1);
  assert.equal(row(), sheet);
  await h.verify();
}, 180_000);

it.each(['search', 'start', 'sheets', 'none'])('retains only the demand of %s after overlapping consumers leave', async remaining => {
  const h = await library();
  h.show('hidden');
  await h.render({ search: true, start: true, sheets: true });
  await h.render({ search: remaining === 'search', start: remaining === 'start', sheets: remaining === 'sheets' });
  h.check(0, 0);
  await act(async () => h.show('visible'));
  await h.flush();
  const full = Number(remaining === 'start' || remaining === 'sheets');
  h.check(Number(remaining === 'sheets'), Number(remaining !== 'none'), full);
  if (remaining === 'search') assert.equal(document.querySelector('#search')?.textContent, sheet);
  if (remaining === 'start') assert.equal(document.querySelector('#launch')?.textContent, '1');
  if (remaining === 'sheets') assert.equal(row(), sheet);
  const state = h.adapter().snapshot();
  assert.equal(state.catalogRefreshing || state.refreshing || state.catalogReadFailed, false);
  assert.equal(state.error + state.catalogError + state.typesError, '');
  await h.verify();
}, 180_000);

it.each(['epoch', 'discard', 'exit', 'close'])('retires delayed library replies on %s before accepting newer facts', async reason => {
  const h = await library();
  h.delay(true);
  await h.render({ sheets: true });
  await h.flush();
  h.check(1, 1);
  window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
  assert.deepEqual(h.signals.map(signal => signal.aborted), [false, false, false, false]);
  h.delay(false);
  const nowIso = '2026-11-21T12:00:00.000Z';
  if (reason === 'discard') await act(async () => h.adapter().discard());
  if (reason === 'exit') await act(async () => { window.dispatchEvent(new PageTransitionEvent('pagehide')); });
  if (reason === 'close') await h.render({});
  if (reason === 'epoch') await h.render({ sheets: true, nowIso });
  assert.deepEqual(h.signals.slice(0, 4).map(signal => signal.aborted), [true, true, true, true]);
  if (reason !== 'epoch') {
    await h.render({});
    await h.render({ sheets: true });
  }
  await h.flush();
  h.check(2, 2);
  assert.equal(row(), sheet);
  const current = h.adapter().snapshot();
  await act(async () => h.hold.resolve());
  assert.ok(h.adapter().snapshot() === current);
  assert.equal(row(), sheet);
  await h.verify();
}, 180_000);

async function parked(...busy: Path[]) {
  const h = await library();
  for (const name of busy) h.busy.add(name);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await h.render({ sheets: true });
  await h.flush();
  await advance(249);
  h.check(1, 1);
  h.show('hidden');
  await advance(1);
  h.check(1, 1);
  return h;
}

it.each(['catalog', 'compatibility', 'types'] as const)('expires a hidden %s retry with the cold screen and never wakes that attempt', async name => {
  const h = await parked(name);
  await advance(19_749);
  assert.ok(starting());
  assert.ok(document.querySelector('[data-loading-layout], [data-slot="skeleton"]'));
  await advance(1);
  assert.equal(starting(), false);
  assert.ok(!document.querySelector('[data-loading-layout], [data-slot="skeleton"]'));
  const snapshot = h.adapter().snapshot();
  assert.equal(snapshot.refreshing || snapshot.catalogRefreshing, false);
  assert.equal(snapshot.files.length, 1);
  assert.equal(Boolean(snapshot.typesError), name === 'types');
  assert.equal(Boolean(snapshot.catalogError), name !== 'types');
  assert.equal(snapshot.catalogReadFailed, name === 'catalog');
  if (name === 'types') {
    assert.equal(snapshot.compatibility?.libraries.length, 1);
    assert.equal(row(), sheet);
  } else assert.match(document.body.textContent ?? '', /Could not load spreadsheets/u);
  h.busy.clear();
  await act(async () => h.show('visible'));
  await advance(250);
  h.check(1, 1);
  vi.useRealTimers();
  h.show('hidden');
  if (name === 'types') {
    await h.render({});
    await h.render({ sheets: true });
    h.check(1, 1);
    await act(async () => h.show('visible'));
  } else await h.relay.press(() => document.body, /^Retry$/u);
  await h.flush();
  if (name === 'types') h.check(2, 1, 2);
  else h.check(1, 2);
  assert.equal(row(), sheet);
  assert.equal(h.adapter().snapshot().typesError + h.adapter().snapshot().catalogError, '');
  await h.verify();
}, 180_000);

it.each(['revealed', 'blocked'])('keeps the list on the original startup deadline with a %s table', async table => {
  const blocked = table === 'blocked';
  const h = blocked ? await parked('list', 'compatibility') : await parked('list');
  assert.equal(starting(), blocked);
  assert.ok(h.adapter().snapshot().refreshing);
  await advance(19_750);
  const state = h.adapter().snapshot();
  assert.equal(Boolean(state.error), blocked);
  assert.equal(state.refreshing, !blocked);
  assert.equal(starting(), false);
  h.busy.clear();
  vi.useRealTimers();
  await act(async () => h.show('visible'));
  await h.flush();
  h.check(blocked ? 1 : 2, 1);
  if (blocked) assert.match(document.body.textContent ?? '', /Could not load spreadsheets/u);
  else {
    assert.equal(row(), sheet);
    assert.equal(h.adapter().snapshot().files[0]?.id, h.saved.libraryId);
  }
  await h.verify();
}, 180_000);

it.each(['close', 'resume'])('honors %s during a hidden catalogue backoff without renewing attempts', async step => {
  const h = await parked('catalog');
  if (step === 'close') await h.render({});
  await act(async () => {
    h.show('visible');
    h.show('hidden');
  });
  h.check(1, 1);
  await act(async () => h.show('visible'));
  await advance(249);
  const closed = step === 'close';
  h.check(1, closed ? 1 : 2, 1);
  h.show('hidden');
  await advance(1);
  h.check(1, closed ? 1 : 2, 1);
  await act(async () => h.show('visible'));
  await advance(500);
  h.check(1, closed ? 1 : 3, 1);
  assert.equal(Boolean(h.adapter().snapshot().catalogError), !closed);
  assert.equal(h.adapter().snapshot().catalogRefreshing, false);
  if (!closed) assert.match(document.body.textContent ?? '', /Could not load spreadsheets/u);
  vi.useRealTimers();
  await h.verify([], [], closed ? [] : ['operation-failed']);
}, 180_000);

it('takes over hidden list and catalogue reads for registration and exact save readback', async () => {
  const h = await library();
  h.show('hidden');
  await h.render({ sheets: true, search: true });
  h.check(0, 0);
  const port = createSpreadsheetChatRegistrationPort(h.adapter());
  const request = { operationId: 'create', status: 'Generated' as const, workbook: { ...newEditableWorkbook(), name: 'Generated.xlsx' } };
  const registration = port.register(request);
  h.check(1, 0);
  const result = await registration;
  assert.equal(result.state, 'confirmed');
  assert.deepEqual(await port.register(request), result);
  const path = '/api/v1/workbooks/' + result.file.libraryId;
  h.check(1, 1);
  const original = await port.open(result.file);
  const workbook = { ...original, name: 'Changed.xlsx' };
  const updated = await port.register({ operationId: 'update', status: 'Updated', workbook, base: result.file });
  assert.equal(updated.state, 'confirmed');
  assert.equal(updated.file.version, 2);
  h.check(2, 2);
  await act(async () => h.show('visible'));
  await h.flush();
  h.check(2, 2);
  assert.match(document.querySelector('#search')?.textContent ?? '', /Changed.xlsx/u);
  assert.ok(document.querySelector('[aria-label="Changed.xlsx"]'));
  const stored = await h.relay.client.workbookOpen(result.file.libraryId);
  assert.equal(stored.version, 2);
  assert.deepEqual(stored.workbook, workbook);
  await h.verify(['POST /api/v1/workbooks', 'POST ' + path + '/save'], [path, path, path]);
}, 180_000);

it.each(['known', 'lost'])('settles a %s pin reply while hidden with a fresh list after a parked refresh', async reply => {
  const h = await library();
  await h.render({ sheets: true });
  await h.flush();
  await h.render({});
  h.show('hidden');
  await h.render({ sheets: true });
  h.check(1, 1);
  h.action.lose = reply === 'lost';
  await h.relay.press(() => document.body, /^Pin Library\.xlsx$/u);
  await h.relay.waitFor(() => h.adapter().snapshot().catalog[0]?.state.pinned && !h.adapter().snapshot().refreshing
    && !h.adapter().snapshot().pendingLibraries.length || undefined, 'confirmed pin and list');
  const path = '/api/v1/workbooks/' + h.saved.libraryId + '/library-actions';
  assert.ok(h.action.id);
  h.check(2, 2);
  assert.ok(document.querySelector('[aria-label="Unpin Library.xlsx"]'));
  assert.equal((await h.relay.client.workbookLibraryActionStatus(h.saved.libraryId, h.action.id)).state, 'recorded');
  assert.equal((await h.relay.client.workbookCatalog())[0].state.pinned, true);
  await act(async () => h.show('visible'));
  h.check(2, 2);
  const lost = reply === 'lost';
  await h.verify(['POST ' + path], lost ? [path + '/' + h.action.id] : [], lost ? ['network-failed'] : []);
}, 180_000);

it('expires all four hidden first reads without dispatch and retries only the failed catalogue', async () => {
  const h = await library();
  h.show('hidden');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await h.render({ sheets: true, search: true });
  h.check(0, 0);
  await advance(19_999);
  assert.ok(starting());
  await advance(1);
  assert.equal(starting(), false);
  assert.match(document.body.textContent ?? '', /Could not load spreadsheets/u);
  const state = h.adapter().snapshot();
  assert.ok(state.catalogReadFailed && state.error && state.catalogError && state.typesError);
  assert.equal(state.refreshing || state.catalogRefreshing, false);
  assert.ok(document.querySelector('#search')?.textContent);
  await act(async () => h.show('visible'));
  await advance(500);
  h.check(0, 0);
  vi.useRealTimers();
  const retry = [...document.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Retry');
  assert.ok(retry);
  await act(async () => {
    retry.click();
    retry.click();
  });
  await h.flush();
  h.check(0, 1);
  assert.equal(row(), sheet);
  assert.equal(document.querySelector('#search')?.textContent, sheet);
  assert.equal(h.adapter().snapshot().error, state.error);
  await h.verify();
}, 180_000);

it('replaces pre-write library requests and leaves active registration running after the last close', async () => {
  const h = await library();
  h.delay(true);
  await h.render({ sheets: true });
  await h.flush();
  h.check(1, 1);
  h.show('hidden');
  const port = createSpreadsheetChatRegistrationPort(h.adapter());
  const workbook = { ...newEditableWorkbook(), name: 'After.xlsx' };
  const registration = port.register({ operationId: 'create-after', status: 'Generated', workbook });
  h.check(2, 1);
  assert.equal(h.signals[0].aborted, true);
  h.delay(false);
  await h.render({});
  assert.equal(h.signals[4].aborted, false);
  await act(async () => h.hold.resolve());
  const result = await registration;
  assert.equal(result.state, 'confirmed');
  assert.equal(h.signals[4].aborted, false);
  h.check(2, 2);
  const path = '/api/v1/workbooks/' + result.file.libraryId;
  const stored = await h.relay.client.workbookOpen(result.file.libraryId);
  assert.equal(stored.version, 1);
  assert.deepEqual(stored.workbook, { ...workbook, libraryId: result.file.libraryId });
  await act(async () => h.show('visible'));
  await h.render({ search: true });
  assert.match(document.querySelector('#search')?.textContent ?? '', /After\.xlsx/u);
  h.check(2, 2);
  await h.verify(['POST /api/v1/workbooks'], [path]);
}, 180_000);

it.each(['search', 'sheets'])('keeps the raw 503 budget when %s hands off to the other screen in one commit', async first => {
  const h = await library();
  const search = first === 'search';
  h.busy.add('catalog');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  h.show('hidden');
  await h.render({ search, sheets: !search });
  h.check(0, 0);
  await act(async () => h.show('visible'));
  await h.flush();
  await advance(249);
  h.check(Number(!search), 1, Number(!search));
  await h.render({ search: !search, sheets: search });
  await h.flush();
  h.check(1, 1, 1);
  await advance(1);
  h.check(1, 2, 1);
  await advance(500);
  h.check(1, 3, 1);
  assert.ok(h.adapter().snapshot().catalogReadFailed);
  if (search) assert.match(document.body.textContent ?? '', /Could not load spreadsheets/u);
  else assert.ok(document.querySelector('#search')?.textContent);
  vi.useRealTimers();
  await h.verify([], [], ['operation-failed']);
}, 180_000);

async function retainedMapping() {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const workbook = newEditableWorkbook();
  const first = workbook.sheets[0];
  const second = { ...first, id: 'second', name: 'Second', rows: first.rows.map(row => ({ ...row, id: 'second-' + row.id })),
    columnBindings: first.columnBindings?.map(binding => ({ ...binding, id: 'second-' + binding.id, fieldId: null, basis: 'unmapped' as const })) };
  const h = await library({ ...workbook, sheets: [first, second] });
  const otherFile = await h.relay.client.workbookCreate({ ...workbook, name: 'Other.xlsx' });
  const view = { sheets: true, selected: h.saved.libraryId };
  await h.render(view);
  await h.flush();
  h.check(1, 1);
  assert.ok(document.querySelector('button[aria-label="Employee ID column, Employee ID"]'));
  await h.render({});
  return { ...h, view, otherFile, path: '/api/v1/workbooks/' + h.saved.libraryId };
}

async function clearColumn(label = 'Employee ID column, Employee ID') {
  const trigger = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  assert.ok(trigger);
  await act(async () => trigger.click());
  const none = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(item => item.textContent === 'None');
  assert.ok(none);
  await act(async () => none.click());
}

it.each(['edit', 'copy'])('takes over a retained list for a hidden mapping %s and verifies one receipt', async operation => {
  const h = await retainedMapping();
  const copy = operation === 'copy';
  if (copy) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    h.busy.add('list');
    await h.render(h.view);
    await advance(249);
    h.show('hidden');
    await advance(1);
    h.busy.clear();
    vi.useRealTimers();
  } else {
    h.show('hidden');
    await h.render(h.view);
  }
  h.check(copy ? 2 : 1, 1);
  if (copy) await h.relay.press(() => document, /^Use for all 2 worksheets$/u);
  else await clearColumn();
  const id = h.saved.libraryId;
  await h.relay.waitFor(() => h.adapter().draft(id)?.opened?.version === 2 && h.adapter().draft(id)?.phase === 'saved' || undefined, 'saved mapping receipt');
  const stored = await h.relay.client.workbookOpen(id);
  assert.equal(stored.version, 2);
  assert.deepEqual(stored.workbook.sheets.map(item => item.columnBindings?.[1].fieldId), copy ? ['eid', 'eid'] : [null, null]);
  assert.deepEqual(h.adapter().draft(id)?.opened, stored);
  if (copy) assert.match(document.body.textContent ?? '', /Columns copied/u);
  else assert.ok(!document.querySelector('button[aria-label="Employee ID column, Employee ID"]'));
  await act(async () => h.show('visible'));
  await h.verify(['POST ' + h.path + (copy ? '/copy-mapping' : '/save')], [h.path, h.path], [], stored);
  h.check(copy ? 3 : 2, 2);
}, 180_000);

it.each(['permission', 'epoch', 'draft', 'version'])('refuses a retained mapping when %s changes during command discovery', async change => {
  const h = await retainedMapping();
  h.show('hidden');
  await h.render(h.view);
  const id = h.saved.libraryId;
  h.check(1, 1);
  const stored = change === 'version' ? await h.relay.client.workbookSave(id, 1, h.saved.workbook) : h.saved;
  h.delay(true);
  await clearColumn();
  await h.flush();
  h.check(2, 1);
  if (change === 'permission') await h.render({ ...h.view, sample: true });
  if (change === 'epoch') await h.render({ ...h.view, nowIso: '2026-11-21T12:00:00.000Z' });
  if (change === 'draft') await act(async () => h.adapter().change(id, { ...h.saved.workbook, name: 'Later.xlsx' }, true));
  await act(async () => h.hold.resolve());
  await h.render({});
  await act(async () => h.show('visible'));
  await h.verify([], [h.path], [], stored);
  h.check(2, 1);
  assert.equal(h.adapter().draft(id)?.phase, 'edited');
  if (change === 'draft') assert.equal(h.adapter().draft(id)?.document.name, 'Later.xlsx');
}, 180_000);

it('shares a pending raw Search request when the full Sheets screen joins and Search then closes', async () => {
  const h = await library();
  h.show('hidden');
  await h.render({ search: true });
  h.check(0, 0);
  h.delay(true);
  await act(async () => h.show('visible'));
  await h.flush();
  h.check(0, 1, 0);
  await h.render({ search: true, sheets: true });
  await h.flush();
  h.check(1, 1);
  await h.render({ sheets: true });
  assert.equal(h.signals[0].aborted, false);
  await act(async () => h.hold.resolve());
  assert.equal(row(), sheet);
  await h.verify();
  h.check(1, 1);
}, 180_000);

it.each(['selection', 'revisit', 'pagehide', 'missing', 'replacement', 'refused', 'ambiguous', 'lost', 'known'])(
  'binds both queued controls to their retained mapping through %s', async change => {
    const h = await retainedMapping();
    const id = h.saved.libraryId;
    h.show('hidden');
    await h.render(h.view);
    h.check(1, 1);
    h.delay(true);
    if (change === 'missing' || change === 'replacement') h.mapping.list = change;
    h.mapping.reply = change;
    await clearColumn();
    await h.flush();
    h.check(2, 1);
    await clearColumn('Legal name column, Name');
    const draft = () => h.adapter().draft(id);
    const documentBeforeSave = draft()?.document;
    assert.deepEqual(documentBeforeSave?.sheets[0].columnBindings?.map(binding => binding.fieldId), [null, null, 'roster.notes']);
    if (change === 'selection' || change === 'revisit') {
      await h.render({ sheets: true, selected: h.otherFile.libraryId });
      if (change === 'revisit') await h.render(h.view);
    }
    if (change === 'pagehide') await act(async () => { window.dispatchEvent(new PageTransitionEvent('pagehide')); });
    h.delay(false);
    await act(async () => h.hold.resolve());
    const confirmed = change === 'known' || change === 'lost';
    const refused = change === 'refused';
    const ambiguous = change === 'ambiguous';
    const sent = confirmed || refused || ambiguous;
    if (sent) await h.relay.waitFor(() => draft()?.phase === (confirmed ? 'saved' : ambiguous ? 'unconfirmed' : 'edited')
      && (draft()?.phase !== 'edited' || document.body.textContent?.includes('Columns not saved')) || undefined, 'mapping outcome');
    if (ambiguous) {
      await h.relay.press(() => document, /^Reload columns$/u);
      await h.relay.waitFor(() => document.body.textContent?.includes('Save not confirmed, your edits are kept') || undefined, 'held mapping');
    }
    await h.render({});
    await act(async () => h.show('visible'));
    const stored = await h.relay.client.workbookOpen(id);
    if (confirmed) {
      assert.equal(stored.version, 2);
      assert.deepEqual(stored.workbook, documentBeforeSave);
      assert.deepEqual(draft()?.opened, stored);
    } else assert.deepEqual(stored, h.saved);
    assert.equal(draft()?.phase, confirmed ? 'saved' : ambiguous ? 'unconfirmed' : 'edited');
    const reads = Array.from({ length: ambiguous ? 3 : confirmed ? 2 : 1 }, () => h.path);
    const errors = refused ? ['operation-failed'] : ambiguous || change === 'lost' ? ['network-failed'] : [];
    await h.verify(sent ? ['POST ' + h.path + '/save'] : [], reads, errors, stored);
    assert.deepEqual(await h.relay.client.workbookOpen(h.otherFile.libraryId), h.otherFile);
    h.check(2, confirmed ? 2 : 1);
  }, 180_000);

it.each(['raw failure', 'raw close', 'full failure', 'full close'])('keeps the original retry budget for %s alone', async mode => {
  const h = await library();
  const search = mode.startsWith('raw');
  const close = mode.endsWith('close');
  h.busy.add(search ? 'catalog' : 'compatibility');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  h.show('hidden');
  await h.render({ search, start: !search });
  h.check(0, 0);
  await act(async () => h.show('visible'));
  await h.flush();
  await advance(249);
  h.show('hidden');
  await advance(500);
  h.check(0, 1, Number(!search));
  if (close) await h.render({});
  await act(async () => h.show('visible'));
  await advance(500);
  const attempts = close ? 1 : 3;
  h.check(0, search ? attempts : 1, search ? 0 : attempts, Number(!search));
  const state = h.adapter().snapshot();
  assert.equal(state.catalogReadFailed, search && !close);
  assert.equal(Boolean(state.catalogError), !search && !close);
  assert.equal(state.catalogRefreshing, false);
  if (search && !close) assert.ok(document.querySelector('#search')?.textContent);
  vi.useRealTimers();
  await h.verify([], [], close ? [] : ['operation-failed']);
}, 180_000);

it('ignores the mounted Retry after pagehide retires the failed catalogue', async () => {
  const h = await parked('catalog');
  await advance(19_750);
  vi.useRealTimers();
  await act(async () => { window.dispatchEvent(new PageTransitionEvent('pagehide')); });
  await h.relay.press(() => document.body, /^Retry$/u);
  await act(async () => h.show('visible'));
  h.check(1, 1);
  await h.verify();
}, 180_000);
