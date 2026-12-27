// @vitest-environment jsdom
import { act } from 'react';
import { it, vi } from 'vitest';
import { applyMapping, clearColumn, discoveryRace, library, newerOpenMapping, queuedMapping, recoverMapping, retainedMapping, sheet } from '../../../../support/helpers/dashboard/idle-library-screen.js';
import assert from 'node:assert/strict';
import { createSpreadsheetChatRegistrationPort } from '../../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-chat-registration-model.js';
import { newEditableWorkbook } from '../../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-editor-model.js';
import { mappingOutcome, type Path } from '../../../../support/helpers/dashboard/idle-library-traffic.js';
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const starting = () => Boolean(document.querySelector('[data-startup-loading]'));
const row = () => document.querySelector('[data-sheet]')?.getAttribute('aria-label');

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
    h.queueMapping(id, change);
    await clearColumn();
    await h.flush();
    h.check(2, 1);
    await clearColumn('Legal name column, Name');
    const draft = () => h.adapter().draft(id);
    const documentBeforeSave = draft()?.document;
    assert.ok(documentBeforeSave);
    const bindings = documentBeforeSave.sheets[0].columnBindings;
    assert.ok(bindings);
    assert.deepEqual(bindings.map(binding => binding.fieldId), [null, null, 'roster.notes']);
    if (change === 'selection' || change === 'revisit') {
      await h.render({ sheets: true, selected: h.otherFile.libraryId });
      if (change === 'revisit') await h.render(h.view);
    }
    if (change === 'pagehide') await act(async () => { window.dispatchEvent(new PageTransitionEvent('pagehide')); });
    h.delay(false);
    await act(async () => h.hold.resolve());
    const { confirmed, sent, phase, opens, errors } = mappingOutcome(change);
    if (change === 'refused') await h.relay.waitFor(() => document.body.textContent?.includes('Columns not saved') || undefined, 'refused mapping');
    else if (sent) await h.relay.waitFor(() => draft()?.phase === phase || undefined, 'mapping outcome');
    if (change === 'ambiguous') {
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
    assert.equal(draft()?.phase, phase);
    const reads = Array.from({ length: opens }, () => h.path);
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

it('keeps confirmed v2 editable when a delayed revisit lists v1 and saves exactly one v3', async () => {
  const h = await retainedMapping();
  const id = h.saved.libraryId;
  const draft = () => h.adapter().draft(id);
  await h.render(h.view);
  await h.flush();
  h.refresh.pauseSave = true;
  await clearColumn();
  await h.relay.waitFor(() => h.writes.length || undefined, 'first mapping dispatched');
  assert.deepEqual(h.writes, ['POST ' + h.path + '/save']);
  const second = draft()?.document;
  await h.render({});
  h.delay(true);
  await h.render(h.view);
  await h.flush();
  h.check(3, 1);
  assert.ok(h.adapter().snapshot().refreshing);
  assert.deepEqual(await h.relay.client.workbookOpen(id), h.saved);
  h.delay(false);
  await act(async () => h.save.resolve());
  await h.relay.waitFor(() => draft()?.phase === 'saved' || undefined, 'confirmed v2');
  const v2 = await h.relay.client.workbookOpen(id);
  assert.equal(v2.version, 2);
  assert.deepEqual(v2.workbook, second);
  assert.deepEqual(draft()?.opened, v2);
  await act(async () => h.hold.resolve());
  assert.equal(h.adapter().snapshot().refreshing, false);
  await clearColumn('Legal name column, Name');
  const third = draft()?.document;
  await h.relay.waitFor(() => draft()?.opened?.version === 3 && draft()?.phase === 'saved' || undefined, 'confirmed v3');
  const v3 = await h.relay.client.workbookOpen(id);
  assert.equal(v3.version, 3);
  assert.deepEqual(v3.workbook, third);
  assert.deepEqual(v3.workbook.sheets[0].columnBindings?.map(binding => binding.fieldId), [null, null, 'roster.notes']);
  assert.deepEqual(draft()?.opened, v3);
  await h.verify(Array.from({ length: 2 }, () => 'POST ' + h.path + '/save'), [h.path, h.path, h.path], [], v3);
  h.check(3, 3);
}, 180_000);

function noMappingToast() {
  assert.doesNotMatch(document.body.textContent ?? '', /library is not ready|Could not save the columns|Columns not copied|Columns copied|Changed elsewhere/u);
}

it.each([['edit', 'selection'], ['edit', 'pagehide'], ['copy', 'selection'], ['copy', 'pagehide']])(
  'drops delayed %s feedback after %s without replay', async (operation, exit) => {
    const h = await retainedMapping();
    h.show('hidden');
    await h.render(h.view);
    h.delay(true);
    await applyMapping(operation, h);
    await h.flush();
    h.check(2, 1);
    if (exit === 'selection') await h.render({ sheets: true, selected: h.otherFile.libraryId });
    else await act(async () => { window.dispatchEvent(new PageTransitionEvent('pagehide')); });
    h.delay(false);
    await act(async () => h.hold.resolve());
    noMappingToast();
    await h.render({});
    await act(async () => h.show('visible'));
    await h.verify([], [h.path]);
    assert.deepEqual(await h.relay.client.workbookOpen(h.otherFile.libraryId), h.otherFile);
    h.check(2, 1);
  }, 180_000);

it.each([['edit', 'removed'], ['copy', 'removed'], ['edit', 'failed'], ['copy', 'failed']])(
  'blocks queued %s when the previous save returns a %s catalogue target', async (operation, loss) => {
    const { h, path } = await queuedMapping(operation, loss);
    assert.equal(h.adapter().snapshot().catalogReadFailed, loss === 'failed');
    assert.ok(!document.body.textContent?.includes('Use for all 2 worksheets'));
    noMappingToast();
    h.check(2, loss === 'failed' ? 4 : 2, 2);
    h.refresh.remove = '';
    h.refresh.fail = false;
    await act(async () => { await h.adapter().refreshCatalog(); });
    assert.ok(document.body.textContent?.includes('Use for all 2 worksheets'));
    noMappingToast();
    await h.verify(['POST ' + path + '/save'], [h.path, path, path], loss === 'failed' ? ['network-failed'] : []);
    h.check(2, loss === 'failed' ? 5 : 3, 3);
  }, 180_000);

it.each(['edit', 'copy'])('keeps the workbook visible for queued %s when only compatibility fails', async operation => {
  const { h, path } = await queuedMapping(operation, 'compatibility');
  const copy = operation === 'copy';
  if (copy) await h.relay.waitFor(() => document.body.textContent?.includes('Columns copied') || undefined, 'independent copy');
  assert.ok(h.adapter().snapshot().catalogError);
  assert.equal(h.adapter().snapshot().catalogReadFailed, false);
  assert.ok(document.body.textContent?.includes('Use for all 2 worksheets'));
  assert.equal(document.querySelector('button[aria-label^="Legal name column,"]')?.getAttribute('aria-disabled'), 'true');
  const stored = await h.relay.client.workbookOpen(h.saved.libraryId);
  assert.equal(stored.version, copy ? 2 : 1);
  if (copy) assert.deepEqual(stored.workbook.sheets.map(item => item.columnBindings?.[1].fieldId), ['eid', 'eid']);
  else assert.deepEqual(stored, h.saved);
  const posts = ['POST ' + path + '/save'];
  const reads = [h.path, path, path];
  if (copy) {
    posts.push('POST ' + h.path + '/copy-mapping');
    reads.push(h.path);
  }
  await h.verify(posts, reads, copy ? ['network-failed', 'network-failed'] : ['network-failed'], stored);
  h.check(2, copy ? 3 : 2, copy ? 7 : 4, copy ? 3 : 2);
}, 180_000);

it.each([['edit', 'before'], ['copy', 'before'], ['edit', 'after'], ['copy', 'after'], ['edit', 'cold'], ['copy', 'cold']])(
  'refuses %s until matching discovery after the %s open', async (operation, order) => {
    const race = await discoveryRace(order);
    const { h, stored, reads, errors } = race;
    await applyMapping(operation, h);
    await h.relay.waitFor(() => document.body.textContent?.includes('library is not ready') || undefined, 'mapping refused');
    await h.verify([], reads, errors, stored);
    assert.deepEqual(await h.relay.client.workbookOpen(h.otherFile.libraryId), h.otherFile);
    await recoverMapping(race, operation, order);
  }, 180_000);
it.each(['edit', 'copy'])('revalidates a newer open once before %s on the same visit', newerOpenMapping, 180_000);
