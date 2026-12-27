// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act } from 'react';
import { it } from 'vitest';
import { applyMapping, mappingLibrary, queuedMapping, retainedMapping } from '../../../../support/helpers/dashboard/idle-library-screen.js';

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

it.each(['edit', 'copy'])('refuses %s when only savedAt differs at the same creation and version', async operation => {
  const h = await retainedMapping();
  h.show('hidden');
  await h.render(h.view);
  h.queueMapping(h.saved.libraryId, 'savedAt');
  await applyMapping(operation, h);
  await h.flush();
  h.check(2, 1);
  h.delay(false);
  await act(async () => h.hold.resolve());
  await h.relay.waitFor(() => document.body.textContent?.includes('library is not ready') || undefined, 'revision refused');
  assert.equal(h.adapter().snapshot().error, '');
  assert.deepEqual(h.adapter().draft(h.saved.libraryId)?.opened, h.saved);
  assert.equal(h.adapter().draft(h.saved.libraryId)?.phase, operation === 'edit' ? 'edited' : 'saved');
  await h.render({});
  await act(async () => h.show('visible'));
  await h.verify([], [h.path]);
  h.check(2, 1);
  assert.deepEqual(await h.relay.client.workbookOpen(h.otherFile.libraryId), h.otherFile);
}, 180_000);

async function blockedMapping() {
  assert.doesNotMatch(document.body.textContent ?? '', /Use for all 2 worksheets/u);
  const field = document.querySelector<HTMLButtonElement>('button[aria-label^="Legal name column,"]');
  assert.ok(field);
  assert.equal(field.getAttribute('aria-disabled'), 'true');
  await act(async () => field.click());
  assert.ok(!document.querySelector('[role="menuitemradio"]'));
  noMappingToast();
}

it.each(['cancel', 'takeover'])('keeps failed raw authority through Search %s and stale success until the selected row returns', async mode => {
  const { h, path } = await queuedMapping('copy', 'failed');
  const id = h.saved.libraryId;
  const other = await h.relay.client.workbookOpen(h.otherFile.libraryId);
  const posts = ['POST ' + path + '/save'];
  const reads = [h.path, path, path];
  const errors = ['network-failed'];
  const snapshot = () => h.adapter().snapshot();
  assert.ok(snapshot().catalogReadFailed);
  await blockedMapping();
  await h.render({ sheets: true, selected: other.libraryId });
  await h.render(h.view);
  h.check(2, 4, 2);
  h.refresh.fail = false;
  h.refresh.pausePath = '/api/v1/workbooks/catalog';
  await h.render({ ...h.view, search: true });
  await h.flush();
  h.check(2, 5, 2);
  const retry = h.signals.at(-1);
  assert.ok(retry && !retry.aborted);
  assert.ok(document.querySelector('#search')?.textContent);
  await blockedMapping();
  assert.ok(snapshot().catalogReadFailed);
  await h.render(h.view);
  assert.equal(retry.aborted, false);
  await blockedMapping();
  await h.verify(posts, reads, errors);
  h.refresh.pausePath = '';
  if (mode === 'cancel') {
    await h.render({});
  } else {
    h.refresh.fail = true;
    await act(async () => {
      const takeover = h.adapter().refreshCatalog();
      assert.ok(snapshot().catalogReadFailed);
      assert.ok(retry.aborted);
      await takeover;
    });
    errors.push('network-failed');
    h.check(2, 8, 3);
    await blockedMapping();
    h.refresh.fail = false;
  }
  assert.ok(retry.aborted);
  assert.ok(snapshot().catalogReadFailed);
  await act(async () => h.hold.resolve());
  assert.ok(snapshot().catalogReadFailed);
  await h.verify(posts, reads, errors);
  h.refresh.remove = id;
  if (mode === 'cancel') {
    h.show('hidden');
    await h.render(h.view);
    await blockedMapping();
    await act(async () => h.show('visible'));
    await h.flush();
    h.check(3, 6, 3);
  } else {
    await act(async () => { await h.adapter().refreshCatalog(); });
    h.check(2, 9, 4);
  }
  assert.equal(snapshot().catalogReadFailed, false);
  assert.ok(!snapshot().catalog.some(entry => entry.libraryId === id));
  assert.doesNotMatch(document.body.textContent ?? '', /Use for all 2 worksheets/u);
  assert.ok(!document.querySelector('button[aria-label^="Legal name column,"]'));
  await h.verify(posts, reads, errors);
  assert.deepEqual(await h.relay.client.workbookOpen(other.libraryId), other);
  h.refresh.remove = '';
  await h.relay.press(() => document.body, /^Retry$/u);
  await h.relay.waitFor(() => document.body.textContent?.includes('Use for all 2 worksheets') || undefined, 'current workbook restored');
  assert.deepEqual(h.adapter().draft(id)?.opened, h.saved);
  await applyMapping('copy', h);
  await h.relay.waitFor(() => document.body.textContent?.includes('Columns copied') || undefined, 'copy confirmed');
  const stored = await h.relay.client.workbookOpen(id);
  assert.deepEqual(h.copies, [{ expectedVersion: h.saved.version, worksheetId: h.saved.workbook.sheets[0].id }]);
  assert.equal(stored.createdAt, h.saved.createdAt);
  assert.equal(stored.version, h.saved.version + 1);
  assert.deepEqual(stored.workbook.sheets.map(item => item.columnBindings?.[1].fieldId), ['eid', 'eid']);
  assert.deepEqual(h.adapter().draft(id)?.opened, stored);
  await h.verify([...posts, 'POST ' + h.path + '/copy-mapping'], [...reads, h.path], errors, stored);
  assert.deepEqual(await h.relay.client.workbookOpen(other.libraryId), other);
  if (mode === 'cancel') h.check(3, 8, 5);
  else h.check(2, 11, 6);
}, 180_000);

it.each([['edit', 'savedAt'], ['copy', 'savedAt'], ['edit', 'newer'], ['copy', 'newer']])(
  'refuses %s on first open after a conflicting %s list settles and never replays it', async (operation, conflict) => {
    const h = await mappingLibrary();
    const id = h.saved.libraryId;
    const draft = () => h.adapter().draft(id);
    h.queueMapping(id, conflict);
    h.delay(false);
    await h.render({ sheets: true });
    await h.flush();
    h.check(1, 1);
    assert.equal(h.adapter().snapshot().refreshing, false);
    assert.equal(h.adapter().snapshot().error, '');
    assert.ok(document.querySelector('[data-sheet][aria-label="Library.xlsx"]'));
    const listed = h.adapter().snapshot().files.find(file => file.id === id);
    assert.equal(listed?.version, conflict === 'newer' ? 2 : 1);
    assert.equal(draft(), undefined);
    await h.verify();
    await h.render(h.view);
    await h.flush();
    assert.deepEqual(draft()?.opened, h.saved);
    await applyMapping(operation, h);
    await h.relay.waitFor(() => document.body.textContent?.includes('library is not ready') || undefined, 'first open revision refused');
    const phase = operation === 'edit' ? 'edited' : 'saved';
    assert.equal(draft()?.phase, phase);
    await h.verify([], [h.path]);
    h.check(1, 1);
    assert.deepEqual(await h.relay.client.workbookOpen(h.otherFile.libraryId), h.otherFile);
    h.queueMapping(id, 'current');
    h.delay(false);
    await act(async () => {
      const records = await h.adapter().list();
      const restored = records?.find(record => record.libraryId === id);
      assert.equal(restored?.version, h.saved.version);
      assert.equal(restored?.savedAt, h.saved.savedAt);
    });
    await h.verify([], [h.path]);
    h.check(2, 1);
    assert.equal(draft()?.phase, phase);
    assert.deepEqual(draft()?.opened, h.saved);
    assert.deepEqual(await h.relay.client.workbookOpen(h.otherFile.libraryId), h.otherFile);
  }, 180_000);
