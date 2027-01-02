import { WorkbookLibraryEntrySchema, projectWorkbookCompatibility } from '../../../src/models/dashboard/workbook-library.js';
import { ERROR_CATALOG } from "../../../src/models/failures/error-catalog.js";
import assert from 'node:assert/strict';
import { describe, it, vi } from 'vitest';
import { createSpreadsheetWiringAdapter } from '../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { newEditableWorkbook } from '../../../src/dashboard/surfaces/spreadsheets/spreadsheet-editor-model.js';
import { setSpreadsheetColumnField } from '../../../src/dashboard/surfaces/spreadsheets/spreadsheet-column-import-model.js';
import { DashboardClientError } from '../../../src/dashboard/client/errors.js';
import { createDashboardClient } from '../../../src/dashboard/client/index.js';
import { SETTINGS_READ_DEADLINE_MS } from '../../../src/dashboard/client/read-deadline.js';
import { type SavedWorkbook, type WorkbookSummary } from '../../../src/models/dashboard/workbooks.js';
import { book, saved, savedFromPayload, setup, summaryOf } from '../../support/helpers/dashboard/spreadsheet-wiring-harness.js';

describe('served workbook authority', () => {
  it('lists actual records, opens by identity, and creates local drafts without a POST', async () => {
    const { client, adapter } = setup(); await adapter.list(); assert.equal(adapter.snapshot().files[0].id, 'saved');
    await adapter.open('saved'); assert.equal(adapter.draft('saved')?.opened?.version, 3); assert.deepEqual(client.workbookOpen.mock.calls, [['saved']]);
    const id = adapter.create(newEditableWorkbook()); assert.equal(adapter.draft(id)?.document.libraryId, undefined); assert(adapter.draft(id)?.dirty); assert.equal(client.workbookCreate.mock.calls.length, 0);
  });
  it('saves with the opened version and confirms only exact open readback', async () => {
    const { client, adapter } = setup(); await adapter.open('saved'); const draft = book(); adapter.change('saved', draft, true);
    client.workbookOpen.mockResolvedValueOnce(saved(4, draft)); const result = await adapter.save('saved', draft);
    assert.equal(result.state, 'confirmed'); assert.deepEqual(client.workbookSave.mock.calls, [['saved', 3, draft]]); assert.equal(client.workbookOpen.mock.calls.length, 2); assert.equal(adapter.draft('saved')?.opened?.version, 4);
  });
  it('retains the opened version and exact draft after a typed conflict', async () => {
    const { client, adapter } = setup(); await adapter.open('saved'); const draft = book(); adapter.change('saved', draft, true);
    client.workbookSave.mockRejectedValue(new DashboardClientError({ kind: 'http', status: 409, code: 'WORKBOOK_VERSION_CONFLICT', message: 'Conflict' }));
    assert.equal((await adapter.save('saved', draft)).state, 'conflict'); assert.equal(adapter.draft('saved')?.document, draft); assert.equal(adapter.draft('saved')?.opened?.version, 3);
  });
  it('keeps one original intent across edited drafts and reads only until matching recovery', async () => {
    const { client, adapter } = setup(); await adapter.open('saved'); const draft = book(); adapter.change('saved', draft, true);
    client.workbookSave.mockRejectedValue(new Error('lost response'));
    assert.equal((await adapter.save('saved', draft)).state, 'uncertain');
    const edited = { ...draft, name: 'Edited.xlsx' }; adapter.change('saved', edited, true);
    assert.equal((await adapter.save('saved', edited)).state, 'uncertain'); assert.equal(client.workbookSave.mock.calls.length, 1);
    client.workbookOpen.mockResolvedValueOnce(saved(4, draft));
    assert.equal((await adapter.save('saved', edited)).state, 'uncertain'); assert.equal(client.workbookSave.mock.calls.length, 1); assert.equal(adapter.draft('saved')?.opened?.version, 4); assert.equal(adapter.draft('saved')?.document, edited);
  });
  it('never adopts a create by matching content after losing its generated identity', async () => {
    const { client, adapter } = setup(); const draft = newEditableWorkbook(); const id = adapter.create(draft);
    client.workbookCreate.mockRejectedValue(new Error('lost response')); client.workbookList.mockResolvedValue([summaryOf(saved(1, { ...draft, libraryId: 'generated' }))]);
    assert.equal((await adapter.save(id, draft)).state, 'uncertain'); assert.equal((await adapter.save(id, draft)).state, 'uncertain');
    assert.equal(client.workbookCreate.mock.calls.length, 1); assert.equal(client.workbookList.mock.calls.length, 2); assert.equal(adapter.draft(id)?.document.libraryId, undefined);
  });
  it('adopts only a confirmed generated ID and keeps export from clearing durable dirtiness', async () => {
    const { client, adapter } = setup(); const draft = newEditableWorkbook(); const id = adapter.create(draft);
    client.workbookOpen.mockResolvedValueOnce(saved(1, { ...draft, libraryId: 'generated' }));
    const result = await adapter.save(id, draft); assert.equal(result.state, 'confirmed'); assert.equal(adapter.draft(id)?.dirty, false);
    const adopted = { ...draft, libraryId: 'generated' }; adapter.change(id, adopted, false); assert.equal(adapter.draft(id)?.dirty, false);
    const edited = { ...adopted, name: 'Edited.xlsx' }; adapter.change(id, edited, false); assert.equal(adapter.draft(id)?.dirty, true); assert.equal(adapter.draft('generated'), adapter.draft(id));
  });
  it('retains stale list authority on read failure and ignores superseded lists', async () => {
    const { client, adapter } = setup(); await adapter.list(); client.workbookList.mockRejectedValueOnce(new Error('offline')); await adapter.list(); assert.equal(adapter.snapshot().files.length, 1); assert.equal(adapter.snapshot().error, ERROR_CATALOG.DASHBOARD_READ_FAILED.text);
    let resolve!: (records: WorkbookSummary[]) => void; client.workbookList.mockImplementationOnce(() => new Promise(done => { resolve = done; })); const earlier = adapter.list(); const shared = adapter.list(); assert.equal(earlier, shared); adapter.discard(); await adapter.list(); resolve([]); await earlier; assert.equal(adapter.snapshot().files.length, 1);
  });
});

it('discards ordinary edits, rereads the current version, and keeps UNKNOWN reservations on close', async () => {
  const { client, adapter } = setup(); await adapter.list(); await adapter.open('saved');
  adapter.change('saved', { ...book(), name: 'Discard.xlsx' }, true); adapter.close('saved'); assert.equal(adapter.draft('saved'), undefined);
  client.workbookOpen.mockResolvedValueOnce(saved(8)); await adapter.open('saved'); assert.equal(adapter.draft('saved')?.opened?.version, 8);
  client.workbookSave.mockRejectedValue(new Error('lost')); await adapter.save('saved', book()); adapter.close('saved'); assert(adapter.draft('saved')?.intent);
  await adapter.open('saved'); await adapter.save('saved', book()); assert.equal(client.workbookSave.mock.calls.length, 1);
});
it('requires a fresh matching read to discard later mappings at the divergent immediate successor', async () => {
  const { client, adapter } = setup();
  await adapter.open('saved');
  const original = book();
  const first = { ...original, sheets: [setSpreadsheetColumnField(original.sheets[0], 0, null)] };
  const later = { ...first, sheets: [setSpreadsheetColumnField(first.sheets[0], 1, null)] };
  const successor = saved(4, original);
  const post = Promise.withResolvers<SavedWorkbook>();
  client.workbookSave.mockReturnValueOnce(post.promise);
  adapter.change('saved', first, true);
  const saving = adapter.save('saved', first);
  adapter.change('saved', later, true);
  client.workbookOpen.mockResolvedValueOnce(successor);
  post.reject(new Error('Synthetic save reply lost'));
  assert.equal((await saving).state, 'uncertain');
  const held = adapter.draft('saved');
  assert.ok(held?.phase === 'unconfirmed');
  assert.equal(held.document, later);
  client.workbookOpen.mockResolvedValueOnce(successor);
  const offer = await adapter.reconcileSave('saved', () => true);
  assert.ok(offer.state === 'discard-available');
  assert.equal(adapter.draft('saved'), held);
  assert.equal(await offer.discard(() => false), false);
  assert.equal(client.workbookOpen.mock.calls.length, 3);
  assert.equal(adapter.draft('saved'), held);
  client.workbookOpen.mockResolvedValueOnce(successor);
  assert.equal(await offer.discard(() => true), true);
  assert.equal(client.workbookOpen.mock.calls.length, 4);
  assert.equal(adapter.draft('saved')?.phase, 'saved');
  assert.deepEqual(adapter.draft('saved')?.opened, successor);
  assert.deepEqual(adapter.draft('saved')?.document, original);
  assert.deepEqual(client.workbookSave.mock.calls, [['saved', 3, first]]);
});
it('attaches a late generated ID to newer edits without replacing their values', async () => {
  const { client, adapter } = setup(); const original = newEditableWorkbook(), id = adapter.create(original);
  let settle!: (record: SavedWorkbook) => void; client.workbookCreate.mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
  const save = adapter.save(id, original); const newer = { ...original, name: 'Newer.xlsx' }; adapter.change(id, newer, true);
  client.workbookOpen.mockResolvedValueOnce(saved(1, { ...original, libraryId: 'generated' })); settle(saved(1, { ...original, libraryId: 'generated' }));
  assert.equal((await save).state, 'uncertain'); assert.equal(adapter.draft(id)?.document.name, 'Newer.xlsx'); assert.equal(adapter.draft(id)?.document.libraryId, 'generated'); assert(adapter.draft(id)?.dirty);
  const next = adapter.draft(id)!.document;
  client.workbookOpen.mockResolvedValueOnce(savedFromPayload(2, next));
  await adapter.save(id, next);
  assert.equal(client.workbookSave.mock.calls[0][0], 'generated');
  assert.equal(client.workbookSave.mock.calls[0][1], 1);
});
it('keys late open failures to their selection and keeps successful drafts separate', async () => {
  const { client, adapter } = setup(); let reject!: (error: Error) => void;
  client.workbookOpen.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
  const earlier = adapter.open('earlier'); await adapter.open('saved'); reject(new Error('old failure')); await earlier;
  assert.equal(adapter.snapshot().error, ''); assert.equal(adapter.draft('saved')?.document.libraryId, 'saved'); assert.equal(adapter.draft('earlier'), undefined);
});

it('ignores an older same-ID open that settles before the newly selected request', async () => {
  const { client, adapter } = setup();
  let settleOlder!: (record: SavedWorkbook) => void, settleCurrent!: (record: SavedWorkbook) => void;
  client.workbookOpen.mockImplementationOnce(() => new Promise(resolve => { settleOlder = resolve; }))
    .mockResolvedValueOnce(saved(4, { ...book(), libraryId: 'other' }))
    .mockImplementationOnce(() => new Promise(resolve => { settleCurrent = resolve; }));
  const older = adapter.open('saved'); await adapter.open('other'); const current = adapter.open('saved');
  settleOlder(saved(1, { ...book(), name: 'Stale.xlsx' })); await older;
  assert.equal(adapter.draft('saved'), undefined); assert.equal(adapter.snapshot().opening, 'saved');
  settleCurrent(saved(7, { ...book(), name: 'Current.xlsx' })); await current;
  assert.equal(adapter.draft('saved')?.opened?.version, 7); assert.equal(adapter.draft('saved')?.document.name, 'Current.xlsx'); assert.equal(adapter.snapshot().openError, '');
});
it('does not let a superseded success overwrite the current open failure', async () => {
  const { client, adapter } = setup();
  const cause = new Error('current open failed');
  let settleOlder!: (record: SavedWorkbook) => void;
  client.workbookOpen.mockImplementationOnce(() => new Promise(resolve => { settleOlder = resolve; }))
    .mockRejectedValueOnce(cause);
  const older = adapter.open('saved'); await adapter.open('saved'); settleOlder(saved(1)); await older;
  assert.equal(adapter.draft('saved'), undefined); assert.equal(adapter.snapshot().openError, ERROR_CATALOG.DASHBOARD_READ_FAILED.text);
  assert.equal(adapter.snapshot().openFailure?.cause === cause, true);
});
it('preserves the original UNKNOWN intent and actual readback error without resending', async () => {
  const { client, adapter } = setup(); await adapter.open('saved'); const draft = book(); adapter.change('saved', draft, true);
  client.workbookSave.mockRejectedValue(new Error('response lost')); const readbackError = new Error('readback offline'); client.workbookOpen.mockRejectedValue(readbackError);
  assert.deepEqual(await adapter.save('saved', draft), { state: 'uncertain', reason: 'Save not confirmed.' });
  const intent = adapter.draft('saved')?.intent; assert(intent); assert.equal(intent.expectedVersion, 3); assert.deepEqual(intent.draft, draft);
  assert.equal(intent.error, readbackError);
  assert.equal((await adapter.save('saved', draft)).state, 'uncertain'); assert.equal(adapter.draft('saved')?.intent, intent); assert.equal(client.workbookSave.mock.calls.length, 1);
});
it('clears a typed refusal as a known result while preserving the local draft and opened version', async () => {
  const { client, adapter } = setup(); await adapter.open('saved'); const draft = book(); adapter.change('saved', draft, true);
  client.workbookSave.mockRejectedValue(new DashboardClientError({ kind: 'http', status: 422, code: 'WORKBOOK_INVALID', message: 'Workbook refused.' }));
  const result = await adapter.save('saved', draft);
  assert.deepEqual(result, { state: 'refused', reason: ERROR_CATALOG.WORKBOOK_INVALID.text, sent: true });
  assert.equal(adapter.draft('saved')?.intent, undefined);
  assert.equal(adapter.draft('saved')?.document, draft);
  assert.equal(adapter.draft('saved')?.opened?.version, 3);
});

it('shows catalog recovery for a protected mapping refusal and retains the unsaved draft', async () => {
  const { client, adapter } = setup();
  const code = 'WORKBOOK_MAPPING_SAVE_REFUSED';
  const transport = createDashboardClient({ baseUrl: 'http://relay.test', fetchImpl: async () =>
    Response.json({ state: 'error', code, message: 'Synthetic private server detail', retryable: false }, { status: 400 }) });
  client.workbookSave.mockImplementation((...args) => transport.workbookSave(...args));
  await adapter.open('saved');
  const draft = { ...book(), name: 'Unsaved.xlsx' };
  adapter.change('saved', draft, true);
  const result = await adapter.save('saved', draft);
  assert(result.state === 'refused');
  assert.deepEqual(result, { state: 'refused', reason: ERROR_CATALOG[code].text, sent: true });
  assert.match(result.reason, /Reload saved columns.*original columns.*import a verified source/u);
  assert.equal(adapter.draft('saved')?.intent, undefined);
  assert.equal(adapter.draft('saved')?.document, draft);
  assert.equal(adapter.draft('saved')?.opened?.version, 3);
  assert.equal(client.workbookOpen.mock.calls.length, 1);
});

it('discards every ordinary draft and prevents late list and open responses from restoring discarded state', async () => {
  const { client, adapter } = setup(); await adapter.list(); await adapter.open('saved');
  adapter.change('saved', { ...book(), name: 'Discard.xlsx' }, true);
  const local = adapter.create(newEditableWorkbook());
  const lateList = Promise.withResolvers<WorkbookSummary[]>(), lateOpen = Promise.withResolvers<SavedWorkbook>();
  client.workbookList.mockImplementationOnce(() => lateList.promise);
  client.workbookOpen.mockImplementationOnce(() => lateOpen.promise);
  const listing = adapter.list(), opening = adapter.open('other');
  adapter.discard();
  assert.equal(adapter.draft('saved'), undefined); assert.equal(adapter.draft(local), undefined);
  assert.deepEqual(adapter.snapshot().files.map(file => file.name), [book().name]);
  assert.equal(adapter.snapshot().loading, false); assert.equal(adapter.snapshot().opening, undefined);
  lateList.resolve([summaryOf(saved(1, { ...book(), name: 'Stale.xlsx' }))]);
  lateOpen.resolve(saved(1, { ...book(), libraryId: 'other', name: 'Stale.xlsx' }));
  await Promise.all([listing, opening]);
  assert.equal(adapter.draft('other'), undefined); assert.equal(adapter.draft('saved'), undefined);
  assert.deepEqual(adapter.snapshot().files.map(file => file.name), [book().name]);
  client.workbookOpen.mockResolvedValueOnce(saved(8)); await adapter.open('saved');
  assert.equal(adapter.draft('saved')?.opened?.version, 8);
  assert.equal(client.workbookSave.mock.calls.length, 0); assert.equal(client.workbookCreate.mock.calls.length, 0);
});
it('keeps a pending create and its UNKNOWN intent when discarding other ordinary drafts', async () => {
  const { client, adapter } = setup(); const original = newEditableWorkbook(), id = adapter.create(original);
  const unsent = adapter.create(newEditableWorkbook());
  const response = Promise.withResolvers<SavedWorkbook>();
  client.workbookCreate.mockImplementationOnce(() => response.promise);
  const saving = adapter.save(id, original), intent = adapter.draft(id)?.intent;
  assert(intent); adapter.discard();
  assert.equal(adapter.draft(id)?.intent, intent); assert.equal(adapter.draft(unsent), undefined);
  response.reject(new Error('response lost')); assert.equal((await saving).state, 'uncertain');
  adapter.discard(); assert.equal(adapter.draft(id)?.intent, intent);
  assert.equal((await adapter.save(id, original)).state, 'uncertain');
  assert.equal(adapter.draft(id)?.intent, intent); assert.equal(client.workbookCreate.mock.calls.length, 1);
});

it('retains the exact loaded library during a shared pending revisit and ends rejection in catalog failure', async () => {
  const { client, adapter } = setup(); await adapter.list();
  const files = adapter.snapshot().files;
  const pending = Promise.withResolvers<WorkbookSummary[]>(); client.workbookList.mockImplementationOnce(() => pending.promise);
  const first = adapter.list(), second = adapter.list(); assert.equal(first, second);
  assert.equal(client.workbookList.mock.calls.length, 2); assert.equal(adapter.snapshot().files, files); assert.equal(adapter.snapshot().loading, false);
  pending.reject(new Error('synthetic offline')); await first;
  assert.equal(adapter.snapshot().files, files); assert.equal(adapter.snapshot().error, ERROR_CATALOG.DASHBOARD_READ_FAILED.text);
});

it('resumes the still selected preview after an action-owned read of another workbook', async () => {
  const { client, adapter } = setup();
  const first = Promise.withResolvers<SavedWorkbook>();
  const action = Promise.withResolvers<SavedWorkbook>();
  client.workbookOpen.mockReturnValueOnce(first.promise).mockReturnValueOnce(action.promise).mockResolvedValueOnce(saved(5));
  const view = new AbortController();
  const preview = adapter.open('saved', view);
  const opened = adapter.open('action');
  const calls: readonly (readonly unknown[])[] = client.workbookOpen.mock.calls;
  const signal = calls[0]?.[1];
  assert.ok(signal instanceof AbortSignal && signal.aborted);
  assert.equal(view.signal.aborted, false);
  first.resolve(saved(3));
  action.resolve(saved(4, { ...book(), libraryId: 'action' }));
  await Promise.all([preview, opened]);
  assert.deepEqual(calls.map(([id]) => id), ['saved', 'action', 'saved']);
  assert.equal(adapter.draft('action')?.opened?.version, 4);
  assert.equal(adapter.draft('saved')?.opened?.version, 5);
  assert.equal(client.workbookSave.mock.calls.length, 0);
});

it('reopens a clean workbook at the current version after read-authority replacement', async () => {
  const { client, adapter } = setup();
  await adapter.open('saved');
  assert.equal(adapter.draft('saved')?.opened?.version, 3);
  const current = saved(4, { ...book(), name: 'Current.xlsx' });
  client.workbookOpen.mockResolvedValue(current);
  client.workbookList.mockResolvedValue([summaryOf(current)]);

  adapter.setReadAuthority({});
  await adapter.list();
  await adapter.open('saved');

  assert.equal(adapter.draft('saved')?.opened?.version, 4);
  assert.deepEqual(adapter.draft('saved')?.document, current.workbook);
  assert.deepEqual(adapter.snapshot().files.map(file => file.version), [4]);
  assert.deepEqual(client.workbookOpen.mock.calls, [['saved'], ['saved']]);
  assert.equal(client.workbookSave.mock.calls.length, 0);
  assert.equal(client.workbookCreate.mock.calls.length, 0);
});

for (const operation of ['save', 'create'] as const) it(`keeps the exact UNKNOWN ${operation} reservation across read-authority replacement and refresh without redispatch`, async () => {
  const { client, adapter } = setup();
  const document = operation === 'save' ? book() : newEditableWorkbook();
  let key: string;
  if (operation === 'save') { await adapter.open('saved'); key = 'saved'; client.workbookSave.mockRejectedValue(new Error('lost save reply')); }
  else { key = adapter.create(document); client.workbookCreate.mockRejectedValue(new Error('lost create reply')); }
  assert.equal((await adapter.save(key, document)).state, 'uncertain');
  const draft = adapter.draft(key), intent = draft?.intent; assert.ok(draft); assert.ok(intent);
  const writes = client.workbookSave.mock.calls.length + client.workbookCreate.mock.calls.length;
  adapter.setReadAuthority({}); assert.equal(adapter.snapshot().files.length, 0); assert.equal(adapter.draft(key), draft); assert.equal(adapter.draft(key)?.intent, intent);
  await adapter.list(); assert.equal(adapter.draft(key), draft); assert.equal(adapter.draft(key)?.intent, intent);
  await adapter.open(key); assert.equal(adapter.draft(key), draft);
  assert.equal((await adapter.save(key, document)).state, 'uncertain');
  assert.equal(client.workbookSave.mock.calls.length + client.workbookCreate.mock.calls.length, writes);
  assert.equal(adapter.draft(key)?.intent, intent);
});
it('blocks a new save after read-authority replacement until current library data is read', async () => {
  const { client, adapter } = setup(); await adapter.open('saved');
  const document = { ...book(), name: 'Edited.xlsx' };
  adapter.change('saved', document, true);
  const draft = adapter.draft('saved');
  const pending = Promise.withResolvers<WorkbookSummary[]>();
  client.workbookList.mockReturnValueOnce(pending.promise);
  const listing = adapter.list();
  const stale = adapter.save('saved', document, () => true);
  adapter.setReadAuthority({}); assert.equal((await adapter.save('saved', document)).state, 'refused'); assert.equal(client.workbookSave.mock.calls.length, 0);
  await adapter.list();
  await adapter.open('saved');
  assert.equal(adapter.draft('saved'), draft);
  assert.equal(adapter.draft('saved')?.document, document);
  assert.equal(client.workbookOpen.mock.calls.length, 1);
  pending.resolve([summaryOf(saved())]);
  await listing;
  assert.deepEqual(await stale, { state: 'refused', reason: 'The library changed, reopen this spreadsheet' });
  assert.deepEqual(client.workbookSave.mock.calls, []);
  client.workbookOpen.mockResolvedValueOnce(saved(4, document)); assert.equal((await adapter.save('saved', document)).state, 'confirmed'); assert.equal(client.workbookSave.mock.calls.length, 1);
});

describe('named library actions', () => {
  it('refreshes compatibility with catalog and disables stale eligibility after a failed read', async () => {
    const { client, adapter } = setup(), file = entry();
    client.workbookCatalog.mockResolvedValue([file]); client.workbookTypes.mockResolvedValue([file.type]);
    await adapter.refreshCatalog();
    assert.equal(client.workbookCompatibility.mock.calls.length, 1);
    assert.equal(adapter.snapshot().compatibility?.workflows.length, 0);
    client.workbookCompatibility.mockRejectedValueOnce(new Error('offline'));
    await adapter.refreshCatalog();
    assert.equal(adapter.snapshot().compatibility, undefined);
    assert.equal(adapter.snapshot().catalogError, ERROR_CATALOG.DASHBOARD_READ_FAILED.text);
  });
  it('loads the catalog when its first read gets no answer in time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let catalogReads = 0;
      const bodies: Record<string, unknown> = { '/api/v1/workbooks/catalog': [], '/api/v1/workbooks/compatibility': { workflows: [], libraries: [] }, '/api/v1/workbooks/types': [] };
      const client = createDashboardClient({ baseUrl: 'http://relay.test', fetchImpl: async url => {
        const path = new URL(url).pathname;
        if (path === '/api/v1/workbooks/catalog' && (catalogReads += 1) === 1) return new Promise<Response>(() => undefined);
        return Response.json(bodies[path]);
      } });
      const adapter = createSpreadsheetWiringAdapter(client);
      const refreshing = adapter.refreshCatalog();
      await vi.advanceTimersByTimeAsync(SETTINGS_READ_DEADLINE_MS + 250);
      await refreshing;
      assert.equal(catalogReads, 2);
      assert.equal(adapter.snapshot().catalogError, '');
      assert.deepEqual(adapter.snapshot().compatibility, { workflows: [], libraries: [] });
    } finally { vi.useRealTimers(); }
  });
  it('replaces Run eligibility after a workbook mapping change without replacing the adapter', async () => {
    const { client, adapter } = setup(), file = entry();
    const workflow = { id: 'onboarding', label: 'Onboarding', requiredWorkbookFields: ['eid'],
      workbookReference: { id: 'roster', keyFieldId: 'eid', mode: 'keys' as const, writableFields: [] } };
    const projection = (fieldId: string | undefined) => projectWorkbookCompatibility([workflow], [{ libraryId: file.libraryId,
      version: file.version, origin: { kind: 'local' }, removed: false,
      sheets: [{ id: 'sheet', name: 'People', mappings: fieldId === undefined ? [] : [{ fieldId, column: 0, basis: 'manual' as const }] }] }]);
    client.workbookCatalog.mockResolvedValue([file]);
    client.workbookCompatibility.mockResolvedValueOnce(projection(undefined)).mockResolvedValueOnce(projection('eid')).mockResolvedValueOnce(projection(undefined));
    await adapter.refreshCatalog(); assert.deepEqual(adapter.snapshot().compatibility?.workflows[0].sources, []);
    await adapter.refreshCatalog(); assert.equal(adapter.snapshot().compatibility?.workflows[0].sources[0].sheetId, 'sheet');
    await adapter.refreshCatalog(); assert.deepEqual(adapter.snapshot().compatibility?.workflows[0].sources, []);
  });
  it('keeps verified Run compatibility when the independent type editor read fails', async () => {
    const { client, adapter } = setup(), file = entry();
    client.workbookCatalog.mockResolvedValue([file]); client.workbookTypes.mockRejectedValue(new Error('types offline'));
    await adapter.refreshCatalog();
    assert.equal(adapter.snapshot().compatibility?.libraries[0].libraryId, 'saved');
    assert.equal(adapter.snapshot().catalogError, '');
    assert.equal(adapter.snapshot().typesError, ERROR_CATALOG.DASHBOARD_READ_FAILED.text);
    client.workbookTypes.mockResolvedValue([file.type]);
    assert.equal((await adapter.saveType(file.type)).state, 'confirmed');
    assert.equal(adapter.snapshot().typesError, '');
    await adapter.loadCatalog();
    assert.equal(client.workbookCatalog.mock.calls.length, 2);
    assert.equal(client.workbookCompatibility.mock.calls.length, 2);
    assert.equal(client.workbookTypes.mock.calls.length, 2);
  });
  const entry = () => WorkbookLibraryEntrySchema.parse({ libraryId: 'saved', version: 3, name: 'Roster.xlsx', updatedAt: '2026-11-01T00:00:00Z', rowCount: 0,
    worksheets: [{ id: 'sheet', name: 'People' }], metadata: { typeId: 'roster', sharePoint: null },
    type: { id: 'roster', name: 'Roster', fields: ['eid'], keyFieldId: 'eid', defaultWorkbookId: null },
    state: { libraryId: 'saved', revision: 1, removed: false, pinned: false, tags: [], origin: { kind: 'local' } } });
  it('keeps a retired action unavailable without posting it again', async () => {
    const { client, adapter } = setup(), file = entry();
    client.workbookCatalog.mockResolvedValue([file]); client.workbookTypes.mockResolvedValue([file.type]);
    client.workbookLibraryAction.mockRejectedValue(new Error('lost response'));
    client.workbookLibraryActionStatus.mockResolvedValue({ state: 'retired', code: 'WORKBOOK_ACTION_RETIRED', message: 'This spreadsheet action was retired.' });
    await adapter.refreshCatalog();
    const result = await adapter.changeLibrary(file, { kind: 'remove' });
    assert.equal(result.state, 'refused');
    assert.equal((await adapter.settleLibrary(file.libraryId)).state, 'refused');
    assert.equal(client.workbookLibraryAction.mock.calls.length, 1);
    assert.deepEqual(adapter.snapshot().pendingLibraries, [file.libraryId]);
  });
  it('ignores superseded catalogue reads and refuses changes based on stale authority', async () => {
    const { client, adapter } = setup(), file = entry();
    client.workbookTypes.mockResolvedValue([file.type]);
    let finish!: (files: readonly ReturnType<typeof entry>[]) => void;
    client.workbookCatalog.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const earlier = adapter.refreshCatalog();
    client.workbookCatalog.mockResolvedValue([{ ...file, state: { ...file.state, revision: 2 } }]);
    await adapter.refreshCatalog(); finish([file]); await earlier;
    assert.equal(adapter.snapshot().catalog[0].state.revision, 2);
    assert.equal((await adapter.changeLibrary(file, { kind: 'remove' })).state, 'refused');
    assert.equal(client.workbookLibraryAction.mock.calls.length, 0);
    client.workbookCatalog.mockRejectedValue(new Error('offline')); await adapter.refreshCatalog();
    assert.equal(adapter.snapshot().catalog.length, 1); assert(adapter.snapshot().catalogError);
  });
  it('rechecks an uncertain type save without posting or accepting a different type', async () => {
    const { client, adapter } = setup(), type = entry().type;
    client.workbookPutType.mockRejectedValue(new Error('lost response')); client.workbookTypes.mockResolvedValue([]);
    assert.equal((await adapter.saveType(type)).state, 'uncertain');
    assert.equal((await adapter.saveType({ ...type, name: 'Edited' })).state, 'refused');
    client.workbookTypes.mockResolvedValue([type]); assert.equal((await adapter.saveType(type)).state, 'confirmed');
    assert.equal(client.workbookPutType.mock.calls.length, 1);
  });
});
