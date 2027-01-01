import assert from 'node:assert/strict';
import { describe, it, vi } from 'vitest';
import { newEditableWorkbook } from '../../../src/dashboard/surfaces/spreadsheets/spreadsheet-editor-model.js';
import { closeDraft, copyMapping, editMapping, importWorkbook, reloadSavedMapping } from '../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2-writes.js';
import { datasetOf } from '../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2-dataset-model.js';
import { DashboardClientError } from '../../../src/dashboard/client/errors.js';
import { createDashboardClient } from '../../../src/dashboard/client/index.js';
import { createSpreadsheetWiringAdapter } from '../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { setSpreadsheetColumnField } from '../../../src/dashboard/surfaces/spreadsheets/spreadsheet-column-import-model.js';
import type { WorkbookLibraryQueries } from '../../../src/dashboard/client/queries/workbook-library-queries.js';
import { encodeSavedWorkbook, SavedWorkbookSchema } from '../../../src/models/dashboard/workbooks.js';
import type { EditableWorkbook } from '../../../src/rules/spreadsheets/workbook-io.js';
import { book, saved, savedFromPayload, setup, summaryOf } from '../../support/helpers/dashboard/spreadsheet-wiring-harness.js';

describe('spreadsheet page writes', () => {
  const importReceipt = (document: EditableWorkbook) => ({ workbook: encodeSavedWorkbook(saved(1, { ...document, libraryId: 'generated' })) });
  const importId = '11111111-2222-4333-8444-555555555555', otherImportId = '11111111-2222-4333-8444-555555555556';

  it('refuses an invalid local workbook before dispatch and sends the corrected draft under the same import ID', async () => {
    const { client, adapter } = setup();
    const original = newEditableWorkbook();
    const invalid = { ...original, sheets: [setSpreadsheetColumnField(original.sheets[0], 0, 'eid')] };
    const corrected = { ...original, sheets: [setSpreadsheetColumnField(invalid.sheets[0], 0, null)] };
    assert.equal((await importWorkbook(adapter, importId, invalid, ['Original'])).state, 'failed');
    assert.deepEqual(client.workbookImport.mock.calls, []);
    client.workbookImport.mockResolvedValueOnce(importReceipt(corrected));
    assert.equal((await importWorkbook(adapter, importId, corrected, ['Edited'])).state, 'added');
    assert.deepEqual(client.workbookImport.mock.calls, [[{ importId, workbook: corrected, tags: ['Edited'] }]]);
  });
  it('resumes an uncertain import instead of creating a second workbook, even for an edited document', async () => {
    const { client, adapter } = setup(); const first = newEditableWorkbook(), edited = { ...first, name: 'Renamed.xlsx' };
    client.workbookImport.mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(importReceipt(first));
    assert.equal((await importWorkbook(adapter, importId, first, ['Original'])).state, 'pending');
    assert.equal((await importWorkbook(adapter, importId, edited, ['Edited'])).state, 'added');
    const request = { importId, workbook: first, tags: ['Original'] };
    assert.deepEqual(client.workbookImport.mock.calls, [[request], [request]]);
    assert.equal(client.workbookCreate.mock.calls.length, 0);
  });
  it('joins an import that is still saving instead of creating again', async () => {
    const { client, adapter } = setup(); const document = newEditableWorkbook();
    const { promise, resolve } = Promise.withResolvers<ReturnType<typeof importReceipt>>();
    client.workbookImport.mockReturnValueOnce(promise);
    const first = importWorkbook(adapter, importId, document, []), second = importWorkbook(adapter, importId, { ...document, name: 'Again.xlsx' }, []);
    resolve(importReceipt(document));
    assert.deepEqual((await Promise.all([first, second])).map(outcome => outcome.state), ['added', 'added']);
    assert.deepEqual(client.workbookImport.mock.calls, [[{ importId, workbook: document, tags: [] }]]);
  });
  it('never lets another draft take over an unconfirmed import; that draft is created on its own', async () => {
    const { client, adapter } = setup(); const first = { ...newEditableWorkbook(), name: 'A.xlsx' }, second = { ...newEditableWorkbook(), name: 'B.xlsx' };
    client.workbookCatalog.mockResolvedValue([]); client.workbookTypes.mockResolvedValue([]);
    client.workbookImport.mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(importReceipt(second));
    assert.equal((await importWorkbook(adapter, importId, first, [])).state, 'pending');
    assert.deepEqual(await importWorkbook(adapter, otherImportId, second, []), { state: 'added', name: 'B.xlsx' });
    assert.deepEqual(client.workbookImport.mock.calls, [[{ importId, workbook: first, tags: [] }], [{ importId: otherImportId, workbook: second, tags: [] }]]);
  });
  it('releases a definitively rejected copy and requires exact readback for a later copy', async () => {
    const { client, adapter } = setup(); await adapter.list(); await adapter.open('saved');
    const worksheet = book().sheets[0].id;
    client.workbookCopyMapping.mockRejectedValueOnce(new DashboardClientError({ kind: 'http', status: 409, code: 'WORKBOOK_VERSION_CONFLICT', message: 'Conflict' }));
    assert.equal((await adapter.copyMapping('saved', worksheet)).state, 'refused');
    assert.equal(adapter.draft('saved')?.phase, 'saved');
    assert.deepEqual(client.workbookOpen.mock.calls, [['saved']]);
    client.workbookCopyMapping.mockImplementationOnce(async () => {
      adapter.change('saved', { ...book(), name: 'Later.xlsx' }, true);
      return saved(4);
    });
    client.workbookOpen.mockResolvedValueOnce(saved(4, { ...book(), name: 'Different.xlsx' }));
    assert.equal((await adapter.copyMapping('saved', worksheet)).state, 'uncertain');
    const held = adapter.draft('saved');
    assert.equal(held?.phase, 'unconfirmed');
    assert.equal(held.document.name, 'Later.xlsx');
    assert.equal((await adapter.copyMapping('saved', worksheet)).state, 'refused');
    client.workbookOpen.mockResolvedValueOnce(saved(4));
    assert.equal((await adapter.save('saved', held.document)).state, 'uncertain');
    assert.equal(adapter.draft('saved')?.phase, 'edited');
    assert.equal(adapter.draft('saved')?.document, held.document);
    assert.equal(adapter.draft('saved')?.opened?.version, 4);
    assert.deepEqual(client.workbookCopyMapping.mock.calls, [['saved', 3, worksheet], ['saved', 3, worksheet]]);
    assert.deepEqual(client.workbookSave.mock.calls, []);
  });
  it('confirms column setup after a lost save reply and reopens the repaired worksheet', async () => {
    const { client, adapter } = setup();
    const original = book(), sheet = { ...original.sheets[0], columnBindings: undefined };
    let store = saved(3, { ...original, sheets: [sheet] });
    client.workbookOpen.mockImplementation(async () => store);
    client.workbookSave.mockImplementationOnce(async (_id, version, document) => {
      store = savedFromPayload(version + 1, document);
      throw new Error('lost reply');
    });
    await adapter.open('saved');
    assert.equal((await editMapping(adapter, 'saved', { worksheet: sheet.id, patch: null, canEdit: () => true })).result?.state, 'confirmed');
    assert.equal(client.workbookSave.mock.calls.length, 1);
    assert.equal(await closeDraft(adapter, 'saved', false), true);
    await adapter.open('saved');
    const reopened = adapter.draft('saved')?.document.sheets[0];
    assert.deepEqual(reopened?.rows, sheet.rows);
    assert.deepEqual(reopened?.columnBindings?.map(binding => binding.fieldId), sheet.rows[0].cells.map(() => null));
  });
  it('holds a setup save through failed reloads and binds later edits to the reconciled version', async () => {
    const { client } = setup();
    const workbookSaveState = vi.fn<WorkbookLibraryQueries['workbookSaveState']>();
    const adapter = createSpreadsheetWiringAdapter({ ...client, workbookSaveState });
    const original = book(), sheet = { ...original.sheets[0], columnBindings: undefined };
    const document = { ...original, sheets: [sheet] };
    let store = saved(3, document);
    client.workbookOpen.mockImplementation(async () => store);
    client.workbookSave.mockRejectedValueOnce(new Error('lost reply'));
    await adapter.open('saved');
    const setupColumns = { worksheet: sheet.id, patch: null, canEdit: () => true };
    assert.equal((await editMapping(adapter, 'saved', setupColumns)).result?.state, 'uncertain');
    const held = adapter.draft('saved');
    assert.ok(held?.intent);
    assert.equal(await closeDraft(adapter, 'saved', false), false);
    assert.equal(await closeDraft(adapter, 'saved', true), false);
    assert.equal(await closeDraft(adapter, 'saved', false, { retainUnconfirmed: true }), true);
    assert.equal(adapter.draft('saved'), held);
    await adapter.open(null);
    await adapter.open('saved');
    assert.equal(adapter.draft('saved'), held);
    assert.equal(held.intent.expectedVersion, 3);
    assert.equal((await editMapping(adapter, 'saved', setupColumns)).result?.state, 'refused');
    assert.equal((await copyMapping(adapter, 'saved', sheet.id, () => true)).state, 'refused');
    assert.equal(client.workbookCopyMapping.mock.calls.length, 0);
    assert.equal(adapter.draft('saved'), held);
    workbookSaveState.mockResolvedValue({ libraryId: 'saved', version: 3, createdAt: store.createdAt, hasQueuedOperation: false });
    assert.equal((await reloadSavedMapping(adapter, 'saved', () => true))?.state, 'uncertain');
    assert.deepEqual(workbookSaveState.mock.calls, []);
    client.workbookOpen.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(saved(2, document));
    assert.equal((await reloadSavedMapping(adapter, 'saved', () => true))?.state, 'uncertain');
    assert.equal((await reloadSavedMapping(adapter, 'saved', () => true))?.state, 'uncertain');
    assert.equal(adapter.draft('saved'), held);
    const read = Promise.withResolvers<ReturnType<typeof saved>>();
    client.workbookOpen.mockReturnValueOnce(read.promise);
    const reload = reloadSavedMapping(adapter, 'saved', () => true);
    await vi.waitFor(() => assert.equal(client.workbookOpen.mock.calls.length, 6));
    adapter.setReadAuthority({});
    store = saved(5, document);
    read.resolve(store);
    assert.equal((await reload)?.state, 'uncertain');
    assert.equal(adapter.draft('saved'), held);
    assert.deepEqual(await reloadSavedMapping(adapter, 'saved', () => true), { state: 'reloaded', version: 5 });
    assert.equal(client.workbookSave.mock.calls.length, 1);
    client.workbookList.mockResolvedValueOnce([summaryOf(store)]);
    assert.equal(await closeDraft(adapter, 'saved', false), true);
    assert.equal(client.workbookList.mock.calls.length, 1); await adapter.open('saved');
    assert.equal(adapter.draft('saved')?.opened?.version, 5);
    assert.equal(adapter.draft('saved')?.document.sheets[0].columnBindings, undefined);
    client.workbookSave.mockImplementationOnce(async (_id, version, workbook) => (store = savedFromPayload(version + 1, workbook)));
    assert.equal((await editMapping(adapter, 'saved', setupColumns)).result?.state, 'confirmed');
    assert.deepEqual(client.workbookSave.mock.calls.map(([id, version]) => [id, version]), [['saved', 3], ['saved', 5]]);
  });
  it('requires same-revision proof scoped to the completed request and workbook', async () => {
    const { client } = setup();
    const workbookSaveState = vi.fn<WorkbookLibraryQueries['workbookSaveState']>();
    const adapter = createSpreadsheetWiringAdapter({ ...client, workbookSaveState });
    const { libraryId, version, createdAt } = saved();
    const proof = { libraryId, version, createdAt, hasQueuedOperation: false };
    await adapter.open(libraryId);
    const sheet = adapter.draft(libraryId)!.document.sheets[0];
    client.workbookSave.mockRejectedValueOnce(new DashboardClientError({ kind: 'http', status: 500, code: 'WORKBOOK_STORAGE_FAILED', message: 'Save failed.' }));
    assert.equal((await editMapping(adapter, libraryId, { worksheet: sheet.id, patch: { eid: datasetOf(sheet).headers[0] }, canEdit: () => true })).result?.state, 'uncertain');
    const held = adapter.draft(libraryId);
    for (const unproved of [{ ...proof, version: version + 1 }, { ...proof, hasQueuedOperation: true }]) {
      workbookSaveState.mockResolvedValueOnce(unproved);
      assert.equal((await reloadSavedMapping(adapter, libraryId, () => true))?.state, 'uncertain');
      assert.equal(adapter.draft(libraryId), held);
    }
    workbookSaveState.mockResolvedValueOnce(proof);
    assert.deepEqual(await reloadSavedMapping(adapter, libraryId, () => true), { state: 'reloaded', version });
    assert.equal(adapter.draft(libraryId)?.intent, undefined);
    assert.equal(client.workbookSave.mock.calls.length, 1);
  });
  it('keeps a setup save unconfirmed when its POST is refused under a superseded authority', async () => {
    const { client } = setup();
    const workbookSaveState = vi.fn<WorkbookLibraryQueries['workbookSaveState']>();
    const adapter = createSpreadsheetWiringAdapter({ ...client, workbookSaveState });
    const original = book(), sheet = { ...original.sheets[0], columnBindings: undefined };
    const current = saved(3, { ...original, sheets: [sheet] });
    client.workbookOpen.mockResolvedValue(current);
    workbookSaveState.mockResolvedValue({ libraryId: 'saved', version: 3, createdAt: current.createdAt, hasQueuedOperation: false });
    await adapter.open('saved');

    const post = Promise.withResolvers<ReturnType<typeof saved>>();
    client.workbookSave.mockReturnValueOnce(post.promise);
    const pending = editMapping(adapter, 'saved', { worksheet: sheet.id, patch: null, canEdit: () => true });
    await vi.waitFor(() => assert.equal(client.workbookSave.mock.calls.length, 1));
    const saving = adapter.draft('saved');
    assert.ok(saving?.phase === 'saving');
    const { intent } = saving;
    adapter.setReadAuthority({});
    post.reject(new DashboardClientError({ kind: 'http', status: 409, code: 'WORKBOOK_VERSION_CONFLICT', message: 'Conflict' }));

    assert.equal((await pending).result?.state, 'uncertain');
    const held = adapter.draft('saved');
    assert.ok(held?.phase === 'unconfirmed');
    assert.equal(held.intent, intent);
    assert.equal(held.document, saving.document);
    assert.equal(held.opened?.version, 3);
    assert.deepEqual(client.workbookOpen.mock.calls, [['saved']]);
    assert.equal(await closeDraft(adapter, 'saved', true), false);

    assert.equal((await reloadSavedMapping(adapter, 'saved', () => true))?.state, 'uncertain');
    assert.equal(adapter.draft('saved'), held);
    const newer = saved(5, { ...current.workbook, libraryId: current.libraryId });
    client.workbookOpen.mockResolvedValueOnce(newer);
    assert.deepEqual(await reloadSavedMapping(adapter, 'saved', () => true), { state: 'reloaded', version: 5 });
    assert.equal(adapter.draft('saved')?.phase, 'saved');
    assert.deepEqual(adapter.draft('saved')?.document, newer.workbook);
    assert.deepEqual(workbookSaveState.mock.calls, []);
    assert.deepEqual(client.workbookSave.mock.calls, [['saved', 3, intent.draft]]);
    assert.equal(await closeDraft(adapter, 'saved', false), true);
  });
  it('holds a mapping save when its original matching readback outlives the authority epoch', async () => {
    const { client, adapter } = setup();
    await adapter.open('saved');
    const sheet = adapter.draft('saved')!.document.sheets[0], headers = datasetOf(sheet).headers;
    const readStarted = Promise.withResolvers<void>(), staleRead = Promise.withResolvers<ReturnType<typeof saved>>();
    client.workbookOpen.mockImplementationOnce(() => {
      readStarted.resolve();
      return staleRead.promise;
    });
    let writable = true;
    const pending = editMapping(adapter, 'saved', { worksheet: sheet.id, patch: { eid: headers[0] }, canEdit: () => writable });
    await readStarted.promise;
    const intent = adapter.draft('saved')?.intent;
    assert.ok(intent);
    const matching = saved(4, { ...intent.draft, libraryId: 'saved' });
    writable = false;
    adapter.setReadAuthority({});
    staleRead.resolve(matching);

    assert.equal((await pending).result?.state, 'uncertain');
    const held = adapter.draft('saved');
    assert.ok(held?.phase === 'unconfirmed');
    assert.equal(held.intent, intent);
    assert.equal(held.opened?.version, 3);
    assert.deepEqual(adapter.snapshot().files, []);
    assert.equal(await closeDraft(adapter, 'saved', true), false);
    assert.equal(await reloadSavedMapping(adapter, 'saved', () => writable), undefined);
    assert.deepEqual(client.workbookOpen.mock.calls, [['saved'], ['saved']]);

    await adapter.list(); await adapter.open('saved'); assert.equal(adapter.draft('saved'), held);
    client.workbookOpen.mockResolvedValueOnce(matching);
    assert.deepEqual(await reloadSavedMapping(adapter, 'saved', () => true), { state: 'confirmed', version: 4 });
    assert.deepEqual(client.workbookOpen.mock.calls, [['saved'], ['saved'], ['saved']]);
    assert.deepEqual(client.workbookSave.mock.calls, [['saved', 3, intent.draft]]);
    assert.deepEqual(adapter.draft('saved')?.document, matching.workbook);
    assert.equal(adapter.draft('saved')?.phase, 'saved');
    assert.equal((await adapter.copyMapping('saved', sheet.id, () => true)).state, 'refused'); assert.deepEqual(client.workbookCopyMapping.mock.calls, []);
    client.workbookList.mockResolvedValueOnce([summaryOf(matching)]); await adapter.list();
    client.workbookSave.mockImplementationOnce(async (_id, version, workbook) => {
      const next = savedFromPayload(version + 1, workbook);
      client.workbookOpen.mockResolvedValueOnce(next);
      return next;
    });
    const renewed = await editMapping(adapter, 'saved', { worksheet: sheet.id, patch: { fullName: headers[1] }, canEdit: () => true });
    assert.equal(renewed.result?.state, 'confirmed');
    assert.deepEqual(client.workbookSave.mock.calls.map(([id, version]) => [id, version]), [['saved', 3], ['saved', 4]]);
    assert.equal(await closeDraft(adapter, 'saved', false), true);
  });
  it('refuses a header that is no longer available before editing the draft', async () => {
    const { client, adapter } = setup();
    await adapter.open('saved');
    const before = adapter.draft('saved');
    assert.ok(before);
    const attempt = await editMapping(adapter, 'saved', { worksheet: before.document.sheets[0].id, patch: { eid: 'Unavailable column' }, canEdit: () => true });
    assert.equal(attempt.result?.state, 'refused');
    assert.equal(adapter.draft('saved'), before);
    assert.equal(client.workbookSave.mock.calls.length, 0);
  });
  it('lets an invalid save draft be discarded when the client proves it failed before dispatch', async () => {
    const { client } = setup();
    const fetchImpl = vi.fn(async () => { throw new Error('Unexpected save dispatch'); });
    const dashboardClient = createDashboardClient({ baseUrl: 'http://workbooks.test', fetchImpl });
    const adapter = createSpreadsheetWiringAdapter({
      ...client,
      workbookSave: (libraryId, expectedVersion, workbook) => dashboardClient.workbookSave(libraryId, expectedVersion, workbook),
    });
    await adapter.open('saved');
    const invalid = { ...book(), libraryId: 'other' };
    adapter.change('saved', invalid, true);
    const result = await adapter.save('saved', invalid); assert.equal(result.state, 'refused'); assert.ok(!('sent' in result));
    assert.deepEqual(fetchImpl.mock.calls, []);
    assert.deepEqual(client.workbookOpen.mock.calls, [['saved']]);
    assert.equal(adapter.draft('saved')?.phase, 'edited');
    assert.equal(await closeDraft(adapter, 'saved', true), true);
  });
  it('sends an edit made while an earlier save is still in flight', async () => {
    const { client, adapter } = setup(); await adapter.list(); await adapter.open('saved');
    const sheet = adapter.draft('saved')!.document.sheets[0], headers = datasetOf(sheet).headers;
    let store = saved(3), release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    client.workbookSave.mockImplementationOnce(async (_id, version, workbook) => {
      await gate;
      return (store = savedFromPayload(version + 1, workbook));
    });
    client.workbookSave.mockImplementation(async (_id, version, workbook) => (store = savedFromPayload(version + 1, workbook)));
    client.workbookOpen.mockImplementation(async () => store);
    const a = editMapping(adapter, 'saved', { worksheet: sheet.id, patch: { eid: headers[0] }, canEdit: () => true });
    await vi.waitFor(() => assert.equal(client.workbookSave.mock.calls.length, 1));
    const b = editMapping(adapter, 'saved', { worksheet: sheet.id, patch: { fullName: headers[1] }, canEdit: () => true });
    release(); await Promise.all([a, b]);
    assert.equal(client.workbookSave.mock.calls.length, 2);
    const bound = store.workbook.sheets[0].columnBindings?.map(binding => binding.fieldId); assert(bound?.includes('eid') && bound.includes('fullName'));
    assert.equal(adapter.draft('saved')?.dirty, false);
  });
  it('saves both of two quick mapping edits and never closes a draft with unsaved edits', async () => {
    const { client, adapter } = setup(); await adapter.list(); await adapter.open('saved');
    const sheet = adapter.draft('saved')!.document.sheets[0], headers = datasetOf(sheet).headers;
    let store = saved(3); client.workbookSave.mockImplementation(async (_id, version, workbook) => (store = savedFromPayload(version + 1, workbook)));
    client.workbookOpen.mockRejectedValueOnce(new Error('lost')).mockImplementation(async () => store);
    const a = editMapping(adapter, 'saved', { worksheet: sheet.id, patch: { eid: headers[0] }, canEdit: () => true });
    const b = editMapping(adapter, 'saved', { worksheet: sheet.id, patch: { fullName: headers[1] }, canEdit: () => true });
    await Promise.all([a, b]); assert.equal(adapter.draft('saved')?.phase, 'unconfirmed');
    assert.equal(client.workbookSave.mock.calls.length, 1); assert.equal(await closeDraft(adapter, 'saved', false), false);
    assert.deepEqual(await reloadSavedMapping(adapter, 'saved', () => true), { state: 'confirmed', version: 4 });
    assert(client.workbookSave.mock.calls.length >= 1); assert.equal(adapter.draft('saved')?.dirty, false);
    const bound = store.workbook.sheets[0].columnBindings?.map(binding => binding.fieldId); assert(bound?.includes('eid') && bound.includes('fullName'));
    assert.equal(await closeDraft(adapter, 'saved', false), true); assert.equal(client.workbookSave.mock.calls.length, 1);
  });
  it('keeps a draft whose save was refused until the operator discards it', async () => {
    const { client, adapter } = setup(); await adapter.list(); await adapter.open('saved');
    const sheet = adapter.draft('saved')!.document.sheets[0], headers = datasetOf(sheet).headers;
    client.workbookSave.mockRejectedValue(new DashboardClientError({ kind: 'http', status: 409, code: 'WORKBOOK_VERSION_CONFLICT', message: 'Conflict' }));
    const { result } = await editMapping(adapter, 'saved', { worksheet: sheet.id, patch: { eid: headers[0] }, canEdit: () => true });
    assert.notEqual(result?.state, 'confirmed'); assert.equal(client.workbookSave.mock.calls.length, 1);
    assert.equal(await closeDraft(adapter, 'saved', false), false);
    assert.equal(await closeDraft(adapter, 'saved', true), true);
    assert.equal(adapter.draft('saved'), undefined);
  });
});
describe('a confirmed save settles while the catalog refreshes', () => {
  for (const edit of [false, true]) it(edit ? 'ends edited when the draft changes during the refresh' : 'holds the save, refuses Close and joins a second Save until the refresh ends', async () => {
    const { client, adapter } = setup(); client.workbookCatalog.mockRejectedValueOnce(new Error('offline')); await adapter.refreshCatalog(); assert.equal(adapter.snapshot().catalogLoading, false);
    await adapter.open('saved'); const draft = book(); adapter.change('saved', draft, true);
    const refresh = Promise.withResolvers<Awaited<ReturnType<WorkbookLibraryQueries['workbookCatalog']>>>(); client.workbookCatalog.mockImplementationOnce(() => refresh.promise);
    client.workbookOpen.mockResolvedValueOnce(saved(4, draft));
    const save = adapter.save('saved', draft);
    await vi.waitFor(() => assert.equal(client.workbookCatalog.mock.calls.length, 2));
    const held = adapter.draft('saved'); assert.ok(held);
    assert.equal(held.phase, 'settling'); assert.equal(held.intent, undefined); assert.equal(held.dirty, false); assert.ok(held.saving); assert.equal(held.opened?.version, 4);
    adapter.close('saved'); assert.equal(adapter.draft('saved'), held);
    assert.equal((await adapter.save('saved', draft)).state, 'confirmed'); assert.equal(client.workbookSave.mock.calls.length, 1);
    if (edit) { adapter.change('saved', { ...draft, name: 'Later.xlsx' }, true); assert.equal(adapter.draft('saved')?.phase, 'settling'); assert.equal(adapter.draft('saved')?.dirty, true); }
    refresh.resolve([]); assert.equal((await save).state, 'confirmed');
    const after = adapter.draft('saved'); assert.ok(after);
    assert.equal(after.saving, undefined); assert.equal(after.phase, edit ? 'edited' : 'saved'); assert.equal(after.dirty, edit);
  });
});

it.each([
  { reason: 'missing', records: [] },
  { reason: 'version', records: [summaryOf(saved(4))] },
  { reason: 'creation time', records: [summaryOf(SavedWorkbookSchema.parse({ ...saved(), createdAt: '2026-10-02T00:00:00Z' }))] },
  { reason: 'save time', records: [summaryOf(SavedWorkbookSchema.parse({ ...saved(), savedAt: '2026-10-16T00:00:00Z' }))] },
])('holds a queued mapping when the list disagrees with the open revision on $reason', async ({ records }) => {
  const { client, adapter } = setup();
  await adapter.open('saved');
  const sheet = book().sheets[0];
  const mapping = editMapping(adapter, 'saved', { worksheet: sheet.id, patch: { eid: datasetOf(sheet).headers[0] }, canEdit: () => true });
  const edited = adapter.draft('saved');
  assert.ok(edited?.phase === 'edited');
  client.workbookList.mockResolvedValueOnce(records);
  await adapter.list();
  assert.equal((await mapping).result?.state, 'refused');
  assert.equal(adapter.draft('saved'), edited);
  assert.deepEqual(client.workbookSave.mock.calls, []);
  assert.deepEqual(client.workbookOpen.mock.calls, [['saved']]);
});

it('blocks a queued worksheet copy when spreadsheet access becomes read-only', async () => {
  const { client, adapter } = setup();
  await adapter.open('saved');
  const pending = Promise.withResolvers<ReturnType<typeof saved>>();
  client.workbookCopyMapping.mockReturnValueOnce(pending.promise);
  let writable = true;
  const canEdit = () => writable;
  const worksheet = book().sheets[0].id;
  const first = copyMapping(adapter, 'saved', worksheet, canEdit);
  await vi.waitFor(() => assert.equal(client.workbookCopyMapping.mock.calls.length, 1));
  const queued = copyMapping(adapter, 'saved', worksheet, canEdit);
  writable = false;
  client.workbookOpen.mockResolvedValueOnce(saved(4));
  pending.resolve(saved(4));
  assert.equal((await first).state, 'confirmed');
  assert.equal((await queued).state, 'refused');
  assert.equal(client.workbookCopyMapping.mock.calls.length, 1);
});

it('blocks a repeated copy queued against the same rendered draft after the first copy confirms', async () => {
  const { client, adapter } = setup();
  await adapter.open('saved');
  client.workbookOpen.mockResolvedValueOnce(saved(4));
  client.workbookCopyMapping.mockResolvedValueOnce(saved(4)).mockResolvedValueOnce(saved(5));
  const worksheet = book().sheets[0].id;
  const first = copyMapping(adapter, 'saved', worksheet, () => true);
  const duplicate = copyMapping(adapter, 'saved', worksheet, () => true);
  assert.equal((await first).state, 'confirmed');
  assert.equal((await duplicate).state, 'refused');
  assert.deepEqual(client.workbookCopyMapping.mock.calls, [['saved', 3, worksheet]]);
});
