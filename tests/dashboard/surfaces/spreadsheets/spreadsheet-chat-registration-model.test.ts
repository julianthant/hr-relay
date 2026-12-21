import assert from 'node:assert/strict';
import { beforeEach, describe, it, vi } from 'vitest';
import { EditableWorkbookSchema, SavedWorkbookSchema, WorkbookSaveStateSchema, type SavedWorkbook, type WorkbookSummary } from '../../../../src/models/dashboard/workbooks.js';
import { createSpreadsheetWiringAdapter } from '../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { createSpreadsheetChatRegistrationPort, type SpreadsheetRegistrationRequest } from '../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-chat-registration-model.js';
import { newEditableWorkbook } from '../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-editor-model.js';
import { exportSheetInWorker } from '../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-import-client.js';
import type { WorkbookLibraryQueries } from '../../../../src/dashboard/client/queries/workbook-library-queries.js';
import { WorkbookCompatibilitySchema } from '../../../../src/models/dashboard/workbook-library.js';
vi.mock('../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-import-client.js', () => ({ exportSheetInWorker: vi.fn(async () => 'Name,ID\r\nAlex,10000001'), exportSpreadsheetInWorker: vi.fn(async () => new ArrayBuffer(4)) }));
beforeEach(() => vi.clearAllMocks());
const summaryOf = (record: SavedWorkbook): WorkbookSummary => ({ libraryId: record.libraryId, name: record.workbook.name, typeId: 'general', version: record.version, createdAt: record.createdAt, savedAt: record.savedAt,
  rowCount: record.workbook.sheets.reduce((count, sheet) => count + sheet.rows.length - (sheet.headerRow ?? 1), 0),
  sheets: record.workbook.sheets.map(sheet => ({ name: sheet.name, headerRow: sheet.sourceHeaderRow ?? sheet.headerRow ?? 1, columns: sheet.rows[(sheet.headerRow ?? 1) - 1].cells.map(cell => String(cell.value ?? '')),
    ...(sheet.columnBindings === undefined ? {} : { columnBindings: sheet.columnBindings }) })) });
function world() {
  const versions: SavedWorkbook[] = [];
  const record = (workbook: unknown, version: number) => SavedWorkbookSchema.parse({
    libraryId: 'library-id', version, createdAt: '2026-10-01T00:00:00Z', savedAt: '2026-10-01T00:00:00Z',
    workbook: { ...EditableWorkbookSchema.parse(workbook), libraryId: 'library-id' }
  });
  const client = {
    workbookClone: vi.fn<WorkbookLibraryQueries['workbookClone']>(async () => { throw new Error('Unexpected workbookClone call'); }),
    workbookImport: vi.fn<WorkbookLibraryQueries['workbookImport']>(async () => { throw new Error('Unexpected workbookImport call'); }),
    workbookList: vi.fn(async () => versions.length ? [summaryOf(versions.at(-1)!)] : []),
    workbookOpen: vi.fn(async () => { const saved = versions.at(-1); if (!saved) throw new Error('not found'); return saved; }),
    workbookSaveState: vi.fn<WorkbookLibraryQueries['workbookSaveState']>(async requestedId => {
      const saved = versions.at(-1);
      if (!saved || saved.libraryId !== requestedId) throw new Error('Workbook not found');
      const { libraryId, version, createdAt } = saved;
      return WorkbookSaveStateSchema.parse({ libraryId, version, createdAt, hasQueuedOperation: false });
    }),
    workbookCreate: vi.fn(async (workbook: unknown) => { const saved = record(workbook, 1); versions.push(saved); return saved; }),
    workbookSave: vi.fn(async (_id: string, expected: number, workbook: unknown) => { assert.equal(expected, versions.at(-1)?.version); const saved = record(workbook, expected + 1); versions.push(saved); return saved; }),
    workbookCopyMapping: vi.fn<WorkbookLibraryQueries['workbookCopyMapping']>(async () => { throw new Error('Unexpected workbookCopyMapping call'); }),
    workbookCatalog: vi.fn<WorkbookLibraryQueries['workbookCatalog']>(), workbookCompatibility: vi.fn<WorkbookLibraryQueries['workbookCompatibility']>(async () => WorkbookCompatibilitySchema.parse({ workflows: [], libraries: [] })), workbookTypes: vi.fn<WorkbookLibraryQueries['workbookTypes']>(), workbookPutType: vi.fn<WorkbookLibraryQueries['workbookPutType']>(), workbookLibraryAction: vi.fn<WorkbookLibraryQueries['workbookLibraryAction']>(), workbookLibraryActionStatus: vi.fn<WorkbookLibraryQueries['workbookLibraryActionStatus']>(),
  } satisfies WorkbookLibraryQueries;
  const adapter = createSpreadsheetWiringAdapter(client), port = createSpreadsheetChatRegistrationPort(adapter);
  return { versions, client, adapter, port };
}
describe('chat spreadsheet registration', () => {
  it('registers an attachment once, publishes real version metadata, downloads the current update and refuses an earlier save', async () => {
    const { port, client, adapter, versions } = world();
    const document = { ...newEditableWorkbook(), name: 'Autumn.csv' };
    const request: SpreadsheetRegistrationRequest = { operationId: 'attach-1', status: 'Attached', workbook: document };
    const [first, duplicate] = await Promise.all([port.register(request), port.register(request)]);
    assert.deepEqual(first, duplicate); assert.equal(first.state, 'confirmed'); assert.equal(client.workbookCreate.mock.calls.length, 1);
    if (first.state !== 'confirmed') throw new Error('expected confirmation');
    assert.equal(adapter.snapshot().files[0].status, 'Attached'); assert.equal(adapter.draft(first.file.libraryId)?.dirty, false);
    const updated = { ...versions[0].workbook, name: 'Autumn-updated.csv', sheets: versions[0].workbook.sheets.map(sheet => ({ ...sheet, rows: sheet.rows.map((row, index) => index === 1 ? { ...row, cells: row.cells.map((cell, column) => column === 0 ? { ...cell, value: 'Alex' } : cell) } : row) })) };
    const result = await port.register({ operationId: 'update-1', status: 'Updated', workbook: updated, base: { libraryId: first.file.libraryId, version: 1 } });
    assert.equal(result.state, 'confirmed'); assert.equal(client.workbookSave.mock.calls[0][1], 1);
    if (result.state !== 'confirmed') throw new Error('expected update');
    const download = await port.download(result.file); assert.equal(download.name, 'Autumn-updated.csv'); assert.match(await download.blob.text(), /Alex/);
    await assert.rejects(port.open(first.file), /SPREADSHEET_CHANGED_SINCE_SAVED/, 'an earlier save is not served from later contents');
    assert.equal(vi.mocked(exportSheetInWorker).mock.calls[0][0].rows[1].cells[0].value, 'Alex');
    assert.equal(adapter.snapshot().files[0].version, 2); assert.equal(adapter.snapshot().files[0].status, 'Updated');
  });
  it('never resends an UNKNOWN create and never matches identity by filename/content', async () => {
    const { port, client, versions } = world(); client.workbookCreate.mockRejectedValue(new Error('response lost'));
    const request: SpreadsheetRegistrationRequest = { operationId: 'generated-1', status: 'Generated', workbook: newEditableWorkbook() };
    assert.equal((await port.register(request)).state, 'uncertain');
    assert.equal((await port.register(request)).state, 'uncertain'); assert.equal(client.workbookCreate.mock.calls.length, 1); assert.equal(versions.length, 0);
    assert.equal((await port.register({ ...request, workbook: { ...request.workbook, name: 'changed.xlsx' } })).state, 'refused');
    assert.equal(client.workbookCreate.mock.calls.length, 1);
  });
  it('recovers an UNKNOWN update by reading its original version without another save', async () => {
    const { port, client, versions } = world();
    const first = await port.register({ operationId: 'attach', status: 'Attached', workbook: newEditableWorkbook() }); assert.equal(first.state, 'confirmed');
    const request: SpreadsheetRegistrationRequest = { operationId: 'update', status: 'Updated', workbook: { ...versions[0].workbook, name: 'Updated.xlsx' }, base: { libraryId: 'library-id', version: 1 } };
    client.workbookOpen.mockRejectedValueOnce(new Error('readback offline'));
    assert.equal((await port.register(request)).state, 'uncertain'); assert.equal((await port.register(request)).state, 'confirmed'); assert.equal(client.workbookSave.mock.calls.length, 1);
  });
  it('never saves intervening edits or repeats a confirmed version when a registration is retried', async () => {
    const { port, client, adapter, versions } = world();
    await port.register({ operationId: 'create', status: 'Attached', workbook: newEditableWorkbook() });
    const workbook = { ...versions[0].workbook, name: 'Updated.xlsx' };
    const request: SpreadsheetRegistrationRequest = { operationId: 'update', status: 'Updated', workbook, base: { libraryId: 'library-id', version: 1 } };
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const save = client.workbookSave.getMockImplementation(); assert(save);
    client.workbookSave.mockImplementationOnce(async (...args) => { await blocked; return save(...args); });
    const saving = port.register(request);
    await vi.waitFor(() => assert.equal(client.workbookSave.mock.calls.length, 1));
    adapter.change('library-id', { ...workbook, name: 'Intervening edit.xlsx' }, true);
    release(); assert.equal((await saving).state, 'uncertain');
    assert.equal((await port.register(request)).state, 'conflict');
    assert.equal(adapter.draft('library-id')?.document.name, 'Intervening edit.xlsx');
    adapter.change('library-id', workbook, false);
    const recovered = await port.register(request); assert.equal(recovered.state, 'confirmed');
    if (recovered.state !== 'confirmed') throw new Error('missing original confirmation');
    assert.equal(recovered.file.version, 2); assert.equal(client.workbookSave.mock.calls.length, 1); assert.equal(versions.length, 2);
  });
  it('refuses missing/stale identities, unsaved drafts and invalid attachment content without a write', async () => {
    const { port, client, adapter, versions } = world();
    assert.equal((await port.register({ operationId: 'missing', status: 'Updated', workbook: newEditableWorkbook() })).state, 'refused');
    await port.register({ operationId: 'create', status: 'Generated', workbook: newEditableWorkbook() });
    const base = { libraryId: 'library-id', version: 1 }, workbook = versions[0].workbook;
    const mismatch: SpreadsheetRegistrationRequest = { operationId: 'bad-attach', status: 'Attached', base, workbook: { ...workbook, name: 'Different.xlsx' } };
    assert.equal((await port.register(mismatch)).state, 'refused'); assert.equal((await port.register(mismatch)).state, 'refused');
    adapter.change('library-id', { ...workbook, name: 'Unsent.xlsx' }, true);
    assert.equal((await port.register({ operationId: 'draft', status: 'Updated', base, workbook })).state, 'conflict');
    assert.equal(client.workbookSave.mock.calls.length, 0);
  });
  it('refuses a stale base and an unavailable download version', async () => {
    const { port, versions, client } = world();
    await port.register({ operationId: 'create', status: 'Attached', workbook: newEditableWorkbook() });
    assert.equal((await port.register({ operationId: 'stale', status: 'Updated', base: { libraryId: 'library-id', version: 9 }, workbook: versions[0].workbook })).state, 'conflict');
    await assert.rejects(port.open({ libraryId: 'library-id', version: 9, name: 'Untitled.xlsx', status: 'Updated' }), /SPREADSHEET_CHANGED_SINCE_SAVED/);
    assert.equal(client.workbookSave.mock.calls.length, 0);
  });
});
