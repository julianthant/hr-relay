import { installCurrentWorkbookTables } from "../../support/fixtures/storage/workbook-library-layout.js";
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { Workbook, writeXlsx } from '@shbernal/ts-xlsx';
import { createWorkbookLibraryRepository } from '../../../src/backend/storage/sqlite/workbook-library-repository.js';
import { createWorkbookLibraryService, type WorkbookLibraryRepository, type WorkbookSyncDownload } from '../../../src/backend/workbooks/workbook-library-service.js';
import { encodeEditableWorkbook, encodeSavedWorkbook } from '../../../src/models/dashboard/workbooks.js';
import { WorkbookLibraryError } from '../../../src/backend/workbooks/workbook-library-error.js';
import { initializeMissingColumnBindings } from '../../../src/rules/spreadsheets/column-mapping.js';
import { importWorkbook } from '../../../src/rules/spreadsheets/workbook-io.js';
import { withSheetMapping } from '../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2-dataset-model.js';
import { manualClock } from '../../../src/rules/time/clock.js';
import { unexpectedWorkbookSync } from '../../support/helpers/backend/workbook-sync.js';

const databases: DatabaseSync[] = [];
const roots: string[] = [];
afterEach(() => {
  databases.splice(0).forEach(database => database.close());
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});
const at = '2026-11-02T00:00:00.000Z';
const url = 'https://relay-audit-fixture-one-1.sharepoint.com/sites/hr/Roster.csv';
const signal = () => new AbortController().signal;
const workbook = () => ({ name: 'Roster.xlsx', themes: ['original theme'], hasFormulas: false,
  sheets: [{ id: 'people', name: 'People', hidden: [1], width: 2, headerRow: 1,
    rows: [{ id: 'header', cells: [{ value: 'Label' }, { value: 'Date' }] },
      { id: 'row', cells: [{ value: 'Original', numFmt: '@' }, { value: new Date(at) }] }] }] });

function fixture(sync: WorkbookSyncDownload = unexpectedWorkbookSync, wrap = (repository: WorkbookLibraryRepository) => repository,
  clock = manualClock(new Date(at)), { path = ':memory:', initialize = true } = {}) {
  const database = new DatabaseSync(path);
  databases.push(database);
  if (initialize) {
    installCurrentWorkbookTables(database);
    database.exec("CREATE TABLE runs (id TEXT PRIMARY KEY,state TEXT NOT NULL,lifecycle_json TEXT NOT NULL); CREATE TABLE run_requests (id TEXT PRIMARY KEY,payload_json TEXT NOT NULL)");
  }
  let depth = 0;
  const transaction = <T>(work: () => T) => {
    const savepoint = `nested_${String(depth)}`, outer = depth === 0;
    database.exec(outer ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`);
    depth++;
    try { const result = work(); database.exec(outer ? 'COMMIT' : `RELEASE ${savepoint}`); return result; }
    catch (error) { database.exec(outer ? 'ROLLBACK' : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`); throw error; }
    finally { depth--; }
  };
  const repository = wrap(createWorkbookLibraryRepository({ database, read: transaction, mutate: work => transaction(() => work().result) }));
  return createWorkbookLibraryService({ repository, sync, clock });
}

it('clones the selected current version exactly under a new name without copying its link or pin', async () => {
  const service = fixture(), original = service.create(workbook()), id = original.libraryId;
  const apply = (change: unknown, operationId: string) => service.libraryAction(id, { operationId,
    expectedVersion: service.read(id).version, expectedRevision: service.catalog()[0].state.revision, change }, signal());
  await apply({ kind: 'pin' }, 'pin');
  await apply({ kind: 'link', url }, 'link');
  const edited = structuredClone(service.read(id).workbook);
  edited.sheets[0].rows[1].cells[0].value = 'Current';
  service.save(id, service.read(id).version, edited);
  const source = service.read(id), before = service.catalog();
  const clone = service.cloneWorkbook(id, { name: 'Copy.xlsx', tags: ['Fall'] });
  expect(clone.workbook.libraryId).not.toBe(id);
  expect(clone.workbook.version).toBe(1);
  expect(clone.workbook.workbook).toEqual({ ...encodeEditableWorkbook(source.workbook), libraryId: clone.workbook.libraryId, name: 'Copy.xlsx' });
  expect(service.catalog()).toHaveLength(2);
  expect(service.catalog().find(entry => entry.libraryId === clone.workbook.libraryId)).toMatchObject({
    name: 'Copy.xlsx', metadata: { sharePoint: null }, state: { pinned: false, tags: ['Fall'], origin: { kind: 'local' } },
  });
  expect(service.read(id)).toEqual(source);
  expect(service.catalog().find(entry => entry.libraryId === id)).toEqual(before[0]);
  expect(encodeSavedWorkbook(service.read(clone.workbook.libraryId)).workbook).toEqual(clone.workbook.workbook);
});

it('refuses an existing clone name with a plain sentence and leaves both source and library unchanged', () => {
  const service = fixture(), original = service.create(workbook()), before = service.catalog();
  expect(() => service.cloneWorkbook(original.libraryId, { name: ' roster.XLSX ' })).toThrow(
    'A spreadsheet with this name already exists. Choose a different name.');
  expect(service.catalog()).toEqual(before);
  expect(service.read(original.libraryId)).toEqual(original);
});

it('reports a missing clone source without creating a spreadsheet', () => {
  const service = fixture();
  expect(() => service.cloneWorkbook('missing', { name: 'Copy.xlsx' })).toThrow(expect.objectContaining({ code: 'WORKBOOK_NOT_FOUND' }));
  expect(service.catalog()).toEqual([]);
});

it('imports SharePoint once as one linked spreadsheet with a synced version and given tags', async () => {
  let downloads = 0;
  const service = fixture({ async withDownload(command, use) {
    downloads++;
    expect(service.catalog()).toEqual([]);
    expect(command.link).toEqual({ url, verifiedAt: at });
    return use({ name: 'Roster.csv', bytes: new TextEncoder().encode('Label,Notes\nRemote,Ready\n').buffer },
      { signal: command.signal, assertCurrent: () => command.signal.throwIfAborted() });
  } });
  const imported = await service.importSharePoint({ source: 'sharepoint', url, name: 'Fall roster', tags: ['Fall', 'Payroll'] }, signal());
  expect(downloads).toBe(1);
  expect(service.catalog()).toHaveLength(1);
  const entry = service.catalog()[0];
  expect(entry).toMatchObject({ libraryId: imported.workbook.libraryId, name: 'Fall roster',
    metadata: { sharePoint: { url, verifiedAt: at } }, state: { pinned: false, tags: ['Fall', 'Payroll'], origin: { kind: 'local' } } });
  expect(service.read(entry.libraryId).version).toBe(entry.version);
  expect(service.read(entry.libraryId).workbook.sheets[0].rows[1].cells.map(cell => cell.value)).toEqual(['Remote', 'Ready']);
  expect(service.read(entry.libraryId).version).toBe(imported.workbook.version);
});

it('saves linked workbook mappings at their original column and row positions', async () => {
  const service = fixture({ async withDownload(command, use) {
    const bytes = new TextEncoder().encode('Heading\nNotes,Comments, Legal name ,Source\nOpen,Review,Example,Test\n').buffer;
    return use({ name: 'Roster.csv', bytes }, { signal: command.signal, assertCurrent: () => command.signal.throwIfAborted() });
  } });
  const result = await service.importSharePoint({ source: 'sharepoint', url, name: 'Linked' }, signal());
  const before = service.read(result.workbook.libraryId), sheet = before.workbook.sheets[0];
  expect(before.version).toBe(3);
  expect(sheet).toMatchObject({ id: 'csv', name: 'Sheet 1', width: 4, headerRow: 2, sourceHeaderRow: 2 });
  expect(sheet.columnBindings?.map(binding => [binding.sourceColumn, binding.sourceHeader, binding.fieldId, binding.basis])).toEqual([
    [0, 'Notes', null, 'unmapped'], [1, 'Comments', null, 'unmapped'],
    [2, ' Legal name ', 'fullName', 'header'], [3, 'Source', null, 'unmapped'],
  ]);
  const mapped = withSheetMapping(before.workbook, sheet.id, { 'roster.notes': 'Comments' });
  service.save(before.libraryId, before.version, mapped);
  expect(service.read(before.libraryId)).toMatchObject({ version: 4, workbook: mapped });
  expect(service.read(before.libraryId).workbook.sheets[0].rows).toEqual(sheet.rows);
  await service.libraryAction(before.libraryId, { operationId: 'sync-mapped', expectedVersion: 4,
    expectedRevision: service.catalog()[0].state.revision, change: { kind: 'sync' } }, signal());
  expect(service.read(before.libraryId)).toMatchObject({ version: 5, workbook: mapped });
});

it('preserves a verified all-unmapped linked sheet and refuses a changed layout for review', async () => {
  let csv = 'Heading\n Employee ID ,UCPath ID,Other\n10000001,10000002,Remote\n';
  const service = fixture({ async withDownload(command, use) {
    return use({ name: 'Roster.csv', bytes: new TextEncoder().encode(csv).buffer },
      { signal: command.signal, assertCurrent: () => command.signal.throwIfAborted() });
  } });
  const imported = await service.importSharePoint({ source: 'sharepoint', url, name: 'Linked' }, signal());
  const id = imported.workbook.libraryId, before = service.read(id);
  expect(before.workbook.sheets[0]).toMatchObject({ headerRow: 2, sourceHeaderRow: 2 });
  expect(before.workbook.sheets[0].columnBindings?.map(binding => binding.fieldId)).toEqual([null, null, null]);
  const sync = (operationId: string) => service.libraryAction(id, { operationId, expectedVersion: service.read(id).version,
    expectedRevision: service.catalog()[0].state.revision, change: { kind: 'sync' } }, signal());

  await sync('unchanged-layout');
  const verified = service.read(id), journal = service.journal(id);
  expect(verified).toMatchObject({ version: before.version + 1, workbook: before.workbook });
  csv = csv.replace(' Employee ID ', 'Employee ID');
  await expect(sync('changed-layout')).rejects.toMatchObject({ code: 'WORKBOOK_SYNC_LAYOUT_CHANGED' });
  expect(service.read(id)).toEqual(verified);
  expect(service.libraryActionRecord(id, 'changed-layout')).toBeUndefined();
  expect(service.journal(id)).toEqual(journal);
  expect(service.catalog()[0].sync).toMatchObject({ lastResult: 'failed', lastFailureCode: 'WORKBOOK_SYNC_LAYOUT_CHANGED' });
});

it.each(['prepared', 'absent'] as const)('syncs an unchanged blank-header link with %s bindings', async bindings => {
  const name = 'Roster.csv';
  let csv = ',\nZZZ-A,ZZZ-B\nx,y\n';
  const bytes = () => new TextEncoder().encode(csv).buffer;
  const service = fixture({ async withDownload(command, use) {
    return use({ name, bytes: bytes() }, { signal: command.signal, assertCurrent: () => command.signal.throwIfAborted() });
  } });
  const original = bindings === 'prepared'
    ? (await service.importSharePoint({ source: 'sharepoint', url, name }, signal())).workbook
    : service.create(await importWorkbook(name, bytes()));
  const id = original.libraryId;
  const act = (operationId: string, change: unknown) => service.libraryAction(id, { operationId, expectedVersion: service.read(id).version,
    expectedRevision: service.catalog()[0].state.revision, change }, signal());
  if (bindings === 'absent') await act('older-blank-link', { kind: 'link', url });
  const before = service.read(id), sheet = before.workbook.sheets[0];
  expect(sheet.rows[0].cells.map(cell => cell.value)).toEqual(['', '']);
  expect(sheet.columnBindings?.map(binding => binding.fieldId)).toEqual(bindings === 'prepared' ? [null, null] : undefined);

  await act('unchanged-blank', { kind: 'sync' });
  const synced = service.read(id), journal = service.journal(id);
  expect(synced.version).toBe(before.version + 1);
  expect(synced.workbook.sheets[0]).toEqual({ ...sheet, headerRow: 1, sourceHeaderRow: 1 });
  expect(journal.at(-1)?.changes).toEqual([]);
  csv = csv.replace('x,y', 'x,z');
  await expect(act('changed-blank', { kind: 'sync' })).rejects.toMatchObject({ code: 'WORKBOOK_SYNC_LAYOUT_CHANGED' });
  csv = `\n${csv.replace('x,z', 'x,y')}`;
  await expect(act('shifted-blank', { kind: 'sync' })).rejects.toMatchObject({ code: 'WORKBOOK_SYNC_LAYOUT_CHANGED' });
  expect(service.read(id)).toEqual(synced);
  expect(service.journal(id)).toEqual(journal);
});

it('keeps an explicitly cleared last binding after linked Sync and reopening the saved workbook', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-linked-mapping-'));
  roots.push(root);
  const path = join(root, 'db.sqlite');
  const sync: WorkbookSyncDownload = { async withDownload(command, use) {
    const bytes = new TextEncoder().encode('Employee ID\n10000001\n').buffer;
    return use({ name: 'Roster.csv', bytes }, { signal: command.signal, assertCurrent: () => command.signal.throwIfAborted() });
  } };
  const service = fixture(sync, undefined, undefined, { path });
  const { workbook: { libraryId: id } } = await service.importSharePoint({ source: 'sharepoint', url, name: 'Linked' }, signal());
  const before = service.read(id), sheet = before.workbook.sheets[0];
  expect(sheet.columnBindings?.map(binding => binding.fieldId)).toEqual(['eid']);
  const unmapped = withSheetMapping(before.workbook, sheet.id, { eid: null });
  const saved = service.save(id, before.version, unmapped);
  expect(service.read(id).workbook).toEqual(unmapped);
  await service.libraryAction(id, { operationId: 'sync-cleared', expectedVersion: saved.version,
    expectedRevision: service.catalog()[0].state.revision, change: { kind: 'sync' } }, signal());
  const reopened = fixture(undefined, undefined, undefined, { path, initialize: false });
  expect(reopened.read(id)).toMatchObject({ version: saved.version + 1, workbook: unmapped });
  expect(reopened.journal(id).at(-2)?.changes).toEqual([]);
});

async function duplicateLink(service: ReturnType<typeof fixture>, older: boolean) {
  if (!older) return (await service.importSharePoint({ source: 'sharepoint', url, name: 'Linked' }, signal())).workbook.libraryId;
  const book = workbook(), sheet = book.sheets[0];
  const created = service.create({ ...book, sheets: [{ ...sheet, name: 'Sheet 1', width: 3, hidden: [], headerRow: 2,
    rows: [['Heading', '', ''], [' Employee ID ', ' Employee ID ', 'Other'], ['10000001', '10000002', 'Original']].map((values, index) => ({
      id: `old-${index}`, cells: values.map(value => ({ value })),
    })),
  }] });
  const id = created.libraryId;
  await service.libraryAction(id, { operationId: 'older-duplicate-link', expectedVersion: created.version,
    expectedRevision: service.catalog()[0].state.revision, change: { kind: 'link', url } }, signal());
  return id;
}

it('proves a saved row-two header during linked Sync without initializing missing bindings', async () => {
  let csv = 'Heading\n Employee ID , Employee ID ,Other\n10000001,10000002,Updated\n';
  const service = fixture({ async withDownload(command, use) {
    return use({ name: 'Roster.csv', bytes: new TextEncoder().encode(csv).buffer },
      { signal: command.signal, assertCurrent: () => command.signal.throwIfAborted() });
  } });
  const id = await duplicateLink(service, true);
  const before = service.read(id);
  expect(before.workbook.sheets[0].columnBindings).toBeUndefined();
  const sync = (operationId: string) => service.libraryAction(id, { operationId, expectedVersion: service.read(id).version,
    expectedRevision: service.catalog()[0].state.revision, change: { kind: 'sync' } }, signal());
  await sync('legacy-header-sync');
  const synced = service.read(id), sheet = synced.workbook.sheets[0];
  expect(synced.version).toBe(before.version + 1);
  expect(sheet).toMatchObject({ headerRow: 2, sourceHeaderRow: 2 });
  expect(sheet.columnBindings).toBeUndefined();
  expect(sheet.rows[2].cells[2].value).toBe('Updated');
  csv = `New heading\n${csv}`;
  await expect(sync('legacy-header-shifted')).rejects.toMatchObject({ code: 'WORKBOOK_SYNC_LAYOUT_CHANGED' });
  expect(service.read(id)).toEqual(synced);
  expect(service.libraryActionRecord(id, 'legacy-header-shifted')).toBeUndefined();
});

function typedDuplicateBytes(firstHeader: number | string) {
  const workbook = new Workbook();
  workbook.addWorksheet('People').addRows([[firstHeader, 123, 'Notes'], ['unused', '001', 'Remote']]);
  const bytes = writeXlsx(workbook);
  const data = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(data).set(bytes);
  return data;
}

it('keeps the selected numeric duplicate key header through linked Sync for a keyed workbook type', async () => {
  let bytes = typedDuplicateBytes(123);
  const service = fixture({ async withDownload(command, use) {
    return use({ name: 'Roster.xlsx', bytes }, { signal: command.signal, assertCurrent: () => command.signal.throwIfAborted() });
  } });
  const { workbook: created } = await service.importSharePoint({ source: 'sharepoint', url: url.replace(/\.csv$/u, '.xlsx'), name: 'Typed' }, signal());
  const id = created.libraryId;
  const type = service.putType({ id: 'roster', name: 'Roster', keyFieldId: 'eid', fields: ['eid'], defaultWorkbookId: null });
  expect(service.operatorOperation(id, 'type', { kind: 'metadata', expectedVersion: created.version,
    metadata: { typeId: type.id, sharePoint: service.metadata(id).sharePoint } }).state).toBe('applied');
  const before = service.read(id), selected = structuredClone(before.workbook);
  const binding = selected.sheets[0].columnBindings?.[1];
  if (binding === undefined) throw new Error('Expected prepared numeric header');
  binding.fieldId = 'eid';
  binding.basis = 'manual';
  const saved = service.save(id, before.version, selected);
  const sync = (operationId: string) => service.libraryAction(id, { operationId, expectedVersion: service.read(id).version,
    expectedRevision: service.catalog()[0].state.revision, change: { kind: 'sync' } }, signal());
  await sync('typed-duplicate-sync');
  const synced = service.read(id), sheet = synced.workbook.sheets[0];
  expect(synced.version).toBe(saved.version + 1);
  expect(sheet.columnBindings).toEqual(saved.workbook.sheets[0].columnBindings);
  expect(sheet.rows[0].cells.map(cell => cell.value)).toEqual([123, 123, 'Notes']);
  const snapshot = service.snapshot({ kind: 'selected-source', mode: 'keys', sheetId: sheet.id, expectedVersion: synced.version,
    keyFieldId: 'eid', writableFields: [], libraryId: id, typeId: type.id, keys: ['001', 'unused'], fields: ['eid'] });
  expect(snapshot.rows.map(row => row.state)).toEqual(['matched', 'missing']);
  bytes = typedDuplicateBytes('123');
  await expect(sync('typed-duplicate-string')).rejects.toMatchObject({ code: 'WORKBOOK_SYNC_LAYOUT_CHANGED' });
  expect(service.read(id)).toEqual(synced);
});

it.each([false, true])('retains the second duplicate header through linked Sync and reopening (older link: %s)', async older => {
  const root = mkdtempSync(join(tmpdir(), 'relay-duplicate-mapping-'));
  roots.push(root);
  const path = join(root, 'db.sqlite');
  const csv = 'Heading\n Employee ID , Employee ID ,Other\n10000001,10000002,Original\n';
  let incoming = csv;
  let duringDownload = () => {};
  const service = fixture({ async withDownload(command, use) {
    duringDownload();
    return use({ name: 'Roster.csv', bytes: new TextEncoder().encode(incoming).buffer },
      { signal: command.signal, assertCurrent: () => command.signal.throwIfAborted() });
  } }, undefined, undefined, { path });
  const id = await duplicateLink(service, older), before = service.read(id), sheet = before.workbook.sheets[0];
  const prepared = initializeMissingColumnBindings(before.workbook, sheet.id);
  expect(prepared.sheets[0].columnBindings?.map(binding => binding.fieldId)).toEqual([null, null, null]);
  const selected = withSheetMapping(prepared, sheet.id, { eid: 'Employee ID (2)' });
  const saved = service.save(id, before.version, selected), bindings = saved.workbook.sheets[0].columnBindings;
  expect(service.read(id).workbook).toEqual(selected);
  expect(bindings?.map(binding => binding.fieldId)).toEqual([null, 'eid', null]);
  const sync = (operationId: string) => service.libraryAction(id, { operationId, expectedVersion: service.read(id).version,
    expectedRevision: service.catalog()[0].state.revision, change: { kind: 'sync' } }, signal());
  await sync('duplicate-sync');
  const reopened = fixture(undefined, undefined, undefined, { path, initialize: false }).read(id);
  expect(reopened).toMatchObject({ version: saved.version + 1,
    workbook: { sheets: [{ headerRow: 2, sourceHeaderRow: 2, columnBindings: bindings }] } });
  for (const [change, altered] of Object.entries({ raw: csv.replaceAll(' Employee ID ', 'Employee ID'),
    order: csv.replace(' Employee ID , Employee ID ,Other', 'Other, Employee ID , Employee ID '),
    row: `Title\n${csv}`, missing: 'Heading\n10000001,10000002,Original\n', width: csv.replace('Other\n', 'Other,Extra\n') })) {
    incoming = altered;
    await expect(sync(`duplicate-${change}`)).rejects.toMatchObject({ code: 'WORKBOOK_SYNC_LAYOUT_CHANGED' });
    expect(service.read(id)).toEqual(reopened);
    expect(service.libraryActionRecord(id, `duplicate-${change}`)).toBeUndefined();
  }
  incoming = csv;
  const first = withSheetMapping(reopened.workbook, reopened.workbook.sheets[0].id, { eid: 'Employee ID' });
  duringDownload = () => { service.save(id, reopened.version, first); };
  await expect(sync('stale-duplicate-sync')).rejects.toMatchObject({ code: 'WORKBOOK_VERSION_CONFLICT' });
  expect(service.read(id)).toMatchObject({ version: reopened.version + 1, workbook: first });
  expect(service.libraryActionRecord(id, 'stale-duplicate-sync')).toBeUndefined();
  duringDownload = () => {};
  await sync('new-duplicate-sync');
  expect(service.read(id)).toMatchObject({ version: reopened.version + 2, workbook: first });
});

it('repairs one saved worksheet explicitly and keeps every other mapping and source cell', async () => {
  const service = fixture();
  const book = workbook(), sheet = book.sheets[0];
  const mapped = { ...sheet, id: 'mapped', name: 'Mapped', columnBindings: [
    { id: 'label', sourceColumn: 0, sourceHeader: 'Label', fieldId: 'roster.notes', basis: 'manual' },
    { id: 'date', sourceColumn: 1, sourceHeader: 'Date', fieldId: null, basis: 'unmapped' },
  ] };
  const before = service.create({ ...book, sheets: [sheet, mapped] });
  await service.libraryAction(before.libraryId, { operationId: 'link', expectedVersion: before.version,
    expectedRevision: service.catalog()[0].state.revision, change: { kind: 'link', url } }, signal());
  const linked = service.read(before.libraryId);
  expect(linked.workbook.sheets[0].columnBindings).toBeUndefined();
  const repair = initializeMissingColumnBindings(linked.workbook, sheet.id);
  expect(() => service.save(before.libraryId, before.version, repair)).toThrow(expect.objectContaining({ code: 'WORKBOOK_VERSION_CONFLICT' }));
  expect(service.read(before.libraryId)).toEqual(linked);
  service.save(before.libraryId, linked.version, repair);
  const reopened = service.read(before.libraryId);
  expect(reopened.version).toBe(linked.version + 1);
  expect(reopened.workbook.sheets[0]).toEqual({ ...sheet, columnBindings: [
    { id: 'people:column:0', sourceColumn: 0, sourceHeader: 'Label', fieldId: null, basis: 'unmapped' },
    { id: 'people:column:1', sourceColumn: 1, sourceHeader: 'Date', fieldId: null, basis: 'unmapped' },
  ] });
  expect(reopened.workbook.sheets[1]).toEqual(mapped);
});

it('preserves all-unmapped setup when an older linked sheet syncs the same stored header row', async () => {
  const service = fixture({ async withDownload(command, use) {
    const bytes = new TextEncoder().encode('Heading\nOther,Other\nRemote,Ready\n').buffer;
    return use({ name: 'Roster.csv', bytes }, { signal: command.signal, assertCurrent: () => command.signal.throwIfAborted() });
  } });
  const book = workbook(), sheet = book.sheets[0];
  const created = service.create({ ...book, sheets: [{ ...sheet, name: 'Sheet 1', hidden: [], headerRow: 2,
    rows: [['Heading', ''], ['Other', 'Other'], ['Remote', 'Ready']].map((values, index) => ({
      id: `old-${index}`, sourceRow: index + 1, cells: values.map(value => ({ value })),
    })),
  }] });
  const id = created.libraryId;
  const act = (operationId: string, change: unknown) => service.libraryAction(id, { operationId, expectedVersion: service.read(id).version,
    expectedRevision: service.catalog()[0].state.revision, change }, signal());
  await act('older-link', { kind: 'link', url });
  const linked = service.read(id);
  const repaired = service.save(id, linked.version, initializeMissingColumnBindings(linked.workbook, sheet.id));
  await act('repaired-sync', { kind: 'sync' });
  const current = service.read(id);
  expect(current.version).toBe(repaired.version + 1);
  expect(current.workbook.sheets[0]).toMatchObject({
    headerRow: 2, sourceHeaderRow: 2, columnBindings: repaired.workbook.sheets[0].columnBindings,
    rows: repaired.workbook.sheets[0].rows.map((row, index) => ({ ...row, id: `row-${index}` })),
  });
});

it.each(['download', 'parse', 'abort', 'revoked'] as const)('creates nothing when a SharePoint import fails during %s', async failure => {
  const controller = new AbortController();
  const service = fixture({ async withDownload(command, use) {
    if (failure === 'download') throw new WorkbookLibraryError('WORKBOOK_SYNC_CONTEXT_CHANGED');
    if (failure === 'abort') controller.abort();
    return use({ name: failure === 'parse' ? 'Unreadable.xlsx' : 'Roster.csv',
      bytes: failure === 'parse' ? new ArrayBuffer(1) : new TextEncoder().encode('Label\nRemote\n').buffer },
    { signal: command.signal, assertCurrent() {
      command.signal.throwIfAborted();
      if (failure === 'revoked') throw new WorkbookLibraryError('WORKBOOK_SYNC_CONTEXT_CHANGED');
    } });
  } });
  const original = service.create(workbook()), before = service.catalog();
  const imported = service.importSharePoint({ source: 'sharepoint', url, name: 'Remote' }, controller.signal);
  if (failure === 'parse') await expect(imported).rejects.toMatchObject({ code: 'WORKBOOK_SYNC_IMPORT_FAILED',
    message: 'The downloaded file is not a supported workbook.' });
  else await expect(imported).rejects.toThrow();
  expect(service.catalog()).toEqual(before);
  expect(service.list()).toEqual([original]);
});

it('leaves no spreadsheet when a write after the workbook row fails, so the same name imports on retry', async () => {
  let failSync = true;
  const download: WorkbookSyncDownload = { async withDownload(command, use) {
    return use({ name: 'Roster.csv', bytes: new TextEncoder().encode('Label\nRemote\n').buffer },
      { signal: command.signal, assertCurrent: () => command.signal.throwIfAborted() });
  } };
  const service = fixture(download, repository => ({ ...repository, recordSync(libraryId, record) {
    if (failSync) { failSync = false; throw new WorkbookLibraryError('WORKBOOK_STORAGE_FAILED'); }
    repository.recordSync(libraryId, record);
  } }));
  await expect(service.importSharePoint({ source: 'sharepoint', url, name: 'Remote', tags: ['Fall'] }, signal()))
    .rejects.toMatchObject({ code: 'WORKBOOK_STORAGE_FAILED' });
  expect(service.catalog()).toEqual([]);
  expect(service.list()).toEqual([]);
  const imported = await service.importSharePoint({ source: 'sharepoint', url, name: 'Remote', tags: ['Fall'] }, signal());
  expect(service.catalog()).toHaveLength(1);
  expect(service.catalog()[0]).toMatchObject({ libraryId: imported.workbook.libraryId, name: 'Remote',
    metadata: { sharePoint: { url } }, state: { tags: ['Fall'] }, sync: { lastResult: 'ok' } });
});

it('commits nothing when the provider rejects after the import callback returns, so the same name imports on retry', async () => {
  let failAfterUse = true;
  const service = fixture({ async withDownload(command, use) {
    const value = await use({ name: 'Roster.csv', bytes: new TextEncoder().encode('Label\nRemote\n').buffer },
      { signal: command.signal, assertCurrent: () => command.signal.throwIfAborted() });
    if (failAfterUse) { failAfterUse = false; throw new WorkbookLibraryError('WORKBOOK_SYNC_CONTEXT_CHANGED'); }
    return value;
  } });
  await expect(service.importSharePoint({ source: 'sharepoint', url, name: 'Remote' }, signal()))
    .rejects.toMatchObject({ code: 'WORKBOOK_SYNC_CONTEXT_CHANGED' });
  expect(service.catalog()).toEqual([]);
  expect(service.list()).toEqual([]);
  await service.importSharePoint({ source: 'sharepoint', url, name: 'Remote' }, signal());
  expect(service.catalog().map(entry => entry.name)).toEqual(['Remote']);
});

it('refuses the import write when the provider context changes after the download settles', async () => {
  let current = true;
  const service = fixture({ async withDownload(command, use) {
    const value = await use({ name: 'Roster.csv', bytes: new TextEncoder().encode('Label\nRemote\n').buffer },
      { signal: command.signal, assertCurrent() { if (!current) throw new WorkbookLibraryError('WORKBOOK_SYNC_CONTEXT_CHANGED'); } });
    current = false;
    return value;
  } });
  await expect(service.importSharePoint({ source: 'sharepoint', url, name: 'Remote' }, signal()))
    .rejects.toMatchObject({ code: 'WORKBOOK_SYNC_CONTEXT_CHANGED' });
  expect(service.catalog()).toEqual([]);
});

it('rechecks the import name after downloading so a concurrent create cannot duplicate it', async () => {
  const service = fixture({ async withDownload(command, use) {
    service.create({ ...workbook(), name: 'Remote' });
    return use({ name: 'Roster.csv', bytes: new TextEncoder().encode('Label\nRemote\n').buffer },
      { signal: command.signal, assertCurrent: () => command.signal.throwIfAborted() });
  } });
  await expect(service.importSharePoint({ source: 'sharepoint', url, name: 'Remote' }, signal()))
    .rejects.toMatchObject({ code: 'WORKBOOK_NAME_EXISTS' });
  expect(service.catalog()).toHaveLength(1);
  expect(service.catalog()[0].metadata.sharePoint).toBeNull();
});

it('refuses invalid SharePoint input and an existing name before downloading', async () => {
  const service = fixture(), original = service.create(workbook());
  for (const change of [{ url: 'https://example.com/Roster.csv' }, { name: ' ' }, { tags: ['Repeat', 'repeat'] }]) {
    await expect(service.importSharePoint({ source: 'sharepoint', url, name: 'Remote', ...change }, signal()))
      .rejects.toMatchObject({ code: 'WORKBOOK_INVALID' });
  }
  await expect(service.importSharePoint({ source: 'sharepoint', url, name: 'Roster.xlsx' }, signal()))
    .rejects.toMatchObject({ code: 'WORKBOOK_NAME_EXISTS' });
  expect(service.list()).toEqual([original]);
});

it('keeps the existing local import and its exact data while accepting optional tags', () => {
  const service = fixture(), wire = encodeEditableWorkbook(workbook());
  const local = service.importWorkbook({ workbook: wire });
  const tagged = service.importWorkbook({ workbook: wire, tags: ['Fall'] });
  expect(service.catalog()).toHaveLength(2);
  for (const result of [local, tagged]) {
    expect(result.workbook.version).toBe(1);
    expect(result.workbook.workbook).toEqual({ ...wire, libraryId: result.workbook.libraryId });
    expect(service.metadata(result.workbook.libraryId).sharePoint).toBeNull();
  }
  expect(service.catalog().find(entry => entry.libraryId === local.workbook.libraryId)?.state.tags).toEqual([]);
  expect(service.catalog().find(entry => entry.libraryId === tagged.workbook.libraryId)?.state.tags).toEqual(['Fall']);
});

it.each(['import', 'clone'] as const)('rolls back a tagged %s when its tag write fails', kind => {
  let failTags = true;
  const service = fixture(unexpectedWorkbookSync, repository => ({ ...repository, libraryAction(...args) {
    const receipt = repository.libraryAction(...args);
    if (failTags && receipt.action.change.kind === 'set-tags') throw new WorkbookLibraryError('WORKBOOK_STORAGE_FAILED');
    return receipt;
  } }));
  const source = service.create(workbook()), before = service.catalog(), tags = ['Fall', 'Payroll'];
  const add = () => kind === 'clone' ? service.cloneWorkbook(source.libraryId, { name: 'Copy', tags })
    : service.importWorkbook({ workbook: encodeEditableWorkbook({ ...workbook(), name: 'Copy' }), tags });

  expect(add).toThrow(expect.objectContaining({ code: 'WORKBOOK_STORAGE_FAILED' }));
  expect(service.catalog()).toEqual(before);
  expect(service.list()).toEqual([source]);
  failTags = false;
  const imported = add();
  expect(service.catalog()).toHaveLength(2);
  expect(service.catalog().find(entry => entry.libraryId === imported.workbook.libraryId)?.state.tags).toEqual(tags);
});

it('commits a served Sync revision, action receipt and status together on retry', async () => {
  let downloads = 0, statusWrites = 0;
  const clock = manualClock(new Date(at));
  const service = fixture({ async withDownload(command, use) {
    downloads++;
    const name = downloads === 1 ? 'Original' : 'Updated';
    return use({ name: 'Roster.csv', bytes: new TextEncoder().encode(`Label\n${name}\n`).buffer },
      { signal: command.signal, assertCurrent: () => command.signal.throwIfAborted() });
  } }, repository => ({ ...repository, recordSync(id, record) {
    statusWrites++;
    repository.recordSync(id, record);
    if (statusWrites === 2) throw new WorkbookLibraryError('WORKBOOK_STORAGE_FAILED');
  } }), clock);
  const { workbook: created } = await service.importSharePoint({ source: 'sharepoint', url, name: 'Remote' }, signal());
  const id = created.libraryId, before = service.read(id), catalog = service.catalog(), journal = service.journal(id);
  const action = { operationId: 'retry-sync', expectedVersion: before.version, expectedRevision: catalog[0].state.revision, change: { kind: 'sync' } };
  const sync = () => service.libraryAction(id, action, signal());
  clock.advanceWall(1_000);

  await expect(sync()).rejects.toMatchObject({ code: 'WORKBOOK_STORAGE_FAILED' });
  expect(service.read(id)).toEqual(before);
  expect(service.catalog()).toEqual(catalog);
  expect(service.journal(id)).toEqual(journal);
  expect(service.libraryActionRecord(id, action.operationId)).toBeUndefined();

  const receipt = await sync();
  expect(service.libraryActionRecord(id, action.operationId)).toEqual(receipt);
  expect(service.read(id).version).toBe(before.version + 1);
  expect(service.read(id).workbook.sheets[0].rows[1].cells[0].value).toBe('Updated');
  expect(service.catalog()[0].sync).toMatchObject({ lastResult: 'ok', lastFinishedAt: clock.now().toISOString() });
  expect(service.journal(id)).toHaveLength(journal.length + 1);
  expect(await sync()).toEqual(receipt);
  expect(service.read(id).version).toBe(before.version + 1);
  expect(service.journal(id)).toHaveLength(journal.length + 1);
  expect(downloads).toBe(3);
  expect(statusWrites).toBe(3);
});
