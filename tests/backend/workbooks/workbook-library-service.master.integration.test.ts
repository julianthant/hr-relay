import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { Workbook, writeXlsx } from '@shbernal/ts-xlsx';
import { WorkbookLibraryError } from '../../../src/backend/workbooks/workbook-library-error.js';
import { workbookMatches } from '../../../src/backend/workbooks/master-changes.js';
import { validateWorkbookLibrary } from '../../../src/backend/storage/sqlite/workbook-library-repository.js';
import { encodeSavedWorkbook, type WorkbookOperation } from '../../../src/models/dashboard/workbooks.js';
import { IsoInstantSchema } from '../../../src/rules/identity/ids.js';
import { importWorkbook } from '../../../src/rules/spreadsheets/workbook-io.js';
import { at, masterWorkbookFixture } from "./master-workbook.js";

const runId = '10000000-0000-4000-8000-000000000001';
const { open, roots } = masterWorkbookFixture();

function fixture(path?: string, repeatedHeader = false) {
  const f = open(path);
  const headers = ['EID', 'Legal name', 'Notes'];
  const saved = f.service.create({ name: 'Roster.xlsx', themes: [], hasFormulas: false, sheets: [{ id: 'people', name: 'People', width: 3, hidden: [], headerRow: 1,
    columnBindings: ['eid', 'fullName', 'roster.notes'].map((fieldId, i) => ({ id: `col${i}`, sourceColumn: i, sourceHeader: headers[i], fieldId, basis: 'manual' })),
    rows: [{ id: 'header', cells: headers.map(value => ({ value })) },
      { id: 'alice', cells: [{ value: '001' }, { value: new Date('2000-01-01T00:00:00.000Z') }, { value: null }] },
      { id: 'bob', cells: (repeatedHeader ? headers : ['002', 'Bob', '']).map(value => ({ value })) }] }] });
  f.repository.putType({ id: 'roster', name: 'Roster', keyFieldId: 'eid', fields: ['eid', 'fullName', 'roster.notes'], defaultWorkbookId: null });
  f.service.operatorOperation(saved.libraryId, 'type', { kind: 'metadata', expectedVersion: 1, metadata: { typeId: 'roster', sharePoint: null } });
  const rosterType = f.repository.types().find(type => type.id === 'roster');
  if (!rosterType) throw new Error('roster type missing from fixture');
  f.repository.putType({ ...rosterType, defaultWorkbookId: saved.libraryId });
  const operation = (operationId: string, change: WorkbookOperation['change']): WorkbookOperation => ({ operationId, at, source: { kind: 'run', runId }, change });
  const patch = (operationId: string, key: string, note: string) => operation(operationId, { kind: 'patch', key, values: { 'roster.notes': note } });
  return { ...f, id: saved.libraryId, patch, operation };
}
it('carries a historical keyed owner through legacy Sync before a captured patch enables scoped Sync', () => {
  const f = fixture();
  expect(f.repository.operation(f.id, f.patch('legacy-bob', '002', 'legacy'))).toMatchObject({ state: 'applied' });
  const first = f.service.read(f.id), legacyIncoming = encodeSavedWorkbook(first).workbook;
  legacyIncoming.sheets[0].rows[2].id = 'remote-bob';
  expect(f.repository.operation(f.id, { operationId: 'legacy-sync', source: { kind: 'sync', syncId: 'legacy-sync' }, at,
    change: { kind: 'sync', expectedVersion: first.version, workbook: legacyIncoming } })).toMatchObject({ state: 'applied' });
  const afterLegacy = f.service.read(f.id);
  const captured = { operationId: 'captured-alice', at, source: { kind: 'run-reference' as const, runId: '10000000-0000-4000-8000-000000000001',
    referenceDigest: 'a'.repeat(64), authority: { contentRevision: 1, sheetId: 'people', keyFieldId: 'eid',
      requiredFields: ['eid', 'roster.notes'], writableFields: ['roster.notes'] } },
    change: { kind: 'patch' as const, key: '001', values: { 'roster.notes': 'captured' },
      expectedVersion: afterLegacy.version, selection: { sheetId: 'people', rowId: 'alice', expectedVersion: afterLegacy.version } } };
  expect(f.repository.operation(f.id, captured)).toMatchObject({ state: 'applied' });
  const before = f.service.read(f.id), incoming = encodeSavedWorkbook(before).workbook;
  const sheet = incoming.sheets[0];
  expect(sheet.rows[0].cells.map(cell => cell.value)).toEqual(['EID', 'Legal name', 'Notes']);
  expect(sheet.columnBindings?.map(binding => binding.sourceHeader)).toEqual(['EID', 'Legal name', 'Notes']);
  sheet.rows[1].id = 'new-alice';
  sheet.rows[2].id = 'new-bob';
  sheet.rows[1].cells[2].value = 'remote-alice';
  sheet.rows[2].cells[2].value = 'remote-bob';
  delete sheet.columnBindings;
  expect(f.repository.operation(f.id, { operationId: 'scoped-sync', source: { kind: 'sync', syncId: 'scoped-sync' }, at,
    change: { kind: 'sync', expectedVersion: before.version, workbook: incoming } })).toMatchObject({ state: 'applied' });
  const after = f.service.read(f.id);
  expect(after.workbook.sheets[0].rows[1].cells[2].value).toBe('captured');
  expect(after.workbook.sheets[0].rows[2].cells[2].value).toBe('legacy');
});
it('keeps current content and independent immutable creation after reopen', () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-master-')); roots.push(root); const path = join(root, 'db.sqlite');
  const f = fixture(path), initial = f.repository.creation(f.id);
  const write = f.patch('fill', '001', 'first'), receipt = f.repository.operation(f.id, write);
  expect(receipt.state).toBe('applied');
  f.repository.operation(f.id, f.patch('second', '001', 'second'));
  const reopened = open(path, false);
  expect(reopened.repository.creation(f.id)).toEqual(initial);
  expect(reopened.repository.operation(f.id, write)).toEqual(receipt);
  expect(reopened.repository.read(f.id)?.workbook.sheets[0].rows[1].cells[2].value).toBe('second');
  expect(() => reopened.repository.operation(f.id, f.patch('fill', '001', 'changed'))).toThrow(expect.objectContaining({ code: 'WORKBOOK_OPERATION_CONFLICT' }));
  expect(validateWorkbookLibrary(reopened.database)).toBeGreaterThan(0);
});
it.each(['hasFormulas', 'unsupportedMetadata'] as const)('refuses master edits when imported %s cannot be preserved', field => {
  const f = fixture();
  const source = f.service.read(f.id).workbook;
  const saved = f.service.create({ ...source, libraryId: undefined, [field]: true });
  expect(() => f.service.save(saved.libraryId, saved.version, { ...saved.workbook, name: 'Edited.xlsx', [field]: false }))
    .toThrow(expect.objectContaining({ code: 'WORKBOOK_METADATA_UNSUPPORTED' }));
  const result = f.repository.operation(saved.libraryId, f.patch(`blocked-${field}`, '001', 'unsafe'));
  expect(result).toMatchObject({ state: 'refused', reason: 'metadata-unsupported' });
  expect(f.service.read(saved.libraryId)).toEqual(saved);
});
it('imports the default font and document timestamps and saves an edited master', async () => {
  const source = new Workbook();
  source.properties.created = new Date('2026-11-01T00:00:00.000Z');
  source.properties.modified = new Date(at);
  source.addWorksheet('People').getCell('A1').value = 'Original';
  const bytes = writeXlsx(source);
  const data = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(data).set(bytes);
  const imported = await importWorkbook('Default.xlsx', data);
  expect(imported.unsupportedMetadata).not.toBe(true);
  expect(imported.hasFormulas).toBe(false);
  const f = open(), saved = f.service.create(imported), edited = structuredClone(saved.workbook);
  edited.sheets[0].rows[0].cells[0].value = 'Edited';
  const updated = f.service.save(saved.libraryId, saved.version, edited);
  expect(updated.version).toBe(saved.version + 1);
  expect(f.service.read(saved.libraryId).workbook.sheets[0].rows[0].cells[0].value).toBe('Edited');
});
it('settles missing and duplicate keys without effects and continues FIFO after resolve-required', () => {
  const f = fixture();
  const before = f.repository.read(f.id);
  const missing = f.repository.enqueue(f.id, f.patch('missing', 'absent', 'bad'));
  const next = f.repository.enqueue(f.id, f.patch('next', '001', 'good'));
  expect(missing).toBeLessThan(next); f.repository.drain(f.id);
  expect(f.repository.journal(f.id).slice(-2).map(receipt => receipt.state)).toEqual(['resolve-required', 'applied']);
  expect(f.repository.journal(f.id).at(-2)?.version).toBe(before?.version);
  const live = f.service.read(f.id), workbook = structuredClone(live.workbook);
  workbook.sheets[0].rows.push({ ...structuredClone(workbook.sheets[0].rows[1]), id: 'duplicate' });
  f.service.save(f.id, live.version, workbook);
  expect(f.repository.operation(f.id, f.patch('duplicate', '001', 'bad'))).toMatchObject({ state: 'resolve-required', reason: 'duplicate-key' });
});
it('settles an oversized add without changing content or ownership and drains the following patch', () => {
  const f = fixture();
  const saved = f.service.create({ name: 'At limit.xlsx', themes: [], hasFormulas: false, sheets: [{ id: 'wide', name: 'People', width: 1000, hidden: [], headerRow: 1,
    columnBindings: Array.from({ length: 1000 }, (_, i) => ({ id: `column-${i}`, sourceColumn: i, sourceHeader: i === 0 ? 'EID' : i === 1 ? 'Notes' : '',
      fieldId: i === 0 ? 'eid' : i === 1 ? 'roster.notes' : null, basis: i < 2 ? 'manual' : 'unmapped' })),
    rows: Array.from({ length: 250 }, (_, row) => ({ id: `row-${row}`, cells: Array.from({ length: 1000 }, (_, column) => ({ value: column === 0 ? row === 0 ? 'EID' : `person-${row}` : row === 1 && column === 1 ? null : 'retained' })) })),
  }] });
  const typed = f.service.operatorOperation(saved.libraryId, 'wide-type', { kind: 'metadata', expectedVersion: 1, metadata: { typeId: 'roster', sharePoint: null } });
  expect(typed.state).toBe('applied');
  const persisted = f.database.prepare('SELECT payload_json, ownership_json FROM workbook_library WHERE id=?');
  const before = persisted.get(saved.libraryId);
  expect(before).toBeDefined();
  const receipt = () => f.repository.runOperations(runId).at(-1)?.receipt;
  const oversized = f.repository.enqueue(saved.libraryId, f.operation('too-large', { kind: 'add', sheetId: 'wide', rowId: 'extra', key: 'new-person', values: { 'roster.notes': 'unsafe' } }));
  f.repository.drain(saved.libraryId);
  expect(receipt()).toMatchObject({ sequence: oversized, state: 'refused', reason: 'invalid', version: typed.version, changes: [] });
  expect(persisted.get(saved.libraryId)).toEqual(before);
  const following = f.repository.enqueue(saved.libraryId, f.patch('after-oversized', 'person-1', 'good'));
  f.repository.drain(saved.libraryId);
  expect(following).toBeGreaterThan(oversized);
  expect(receipt()).toMatchObject({ sequence: following, state: 'applied', version: typed.version + 1 });
  expect(f.service.read(saved.libraryId).workbook.sheets[0].rows[1].cells[1].value).toBe('good');
  expect(f.database.prepare('SELECT COUNT(*) AS n FROM workbook_operations WHERE workbook_id=? AND receipt_json IS NULL').get(saved.libraryId)?.n).toBe(0);
});
it.each([
  ['standalone', '', false],
  ['cached formula', '<f>NA()</f>', true],
] as const)('imports a %s OOXML error cell as display text and refuses master edits', async (_kind, formula, hasFormulas) => {
  const { default: JSZip } = await import('jszip');
  const { writeWorkbookXlsx } = await import('../../../src/rules/spreadsheets/workbook-io.js');
  const f = fixture(), source = f.service.read(f.id).workbook;
  const archive = await JSZip.loadAsync(await writeWorkbookXlsx(source));
  const sheet = archive.file('xl/worksheets/sheet1.xml')!;
  archive.file(sheet.name, (await sheet.async('string')).replace(/<c\b[^>]*\br="A1"[^>]*>[\s\S]*?<\/c>/u, `<c r="A1" t="e">${formula}<v>#N/A</v></c>`));
  const imported = await importWorkbook('Error.xlsx', await archive.generateAsync({ type: 'arraybuffer' }));
  expect(imported.sheets[0].rows[0].cells[0].value).toBe('#N/A');
  expect(imported.hasFormulas).toBe(hasFormulas); expect(imported.unsupportedMetadata).toBe(true);
  const saved = f.service.create(imported);
  expect(saved.workbook.sheets[0].rows[0].cells[0].value).toBe('#N/A');
  expect(() => f.service.save(saved.libraryId, saved.version, { ...saved.workbook, hasFormulas: false, unsupportedMetadata: false }))
    .toThrow(expect.objectContaining({ code: 'WORKBOOK_METADATA_UNSUPPORTED' }));
  expect(f.service.read(saved.libraryId)).toEqual(saved);
});
it('retains operator clears as tombstones and rechecks live row selection and field identity', () => {
  const f = fixture(); f.repository.operation(f.id, f.patch('fill', '001', 'filled'));
  const current = f.service.read(f.id), workbook = structuredClone(current.workbook);
  workbook.sheets[0].rows = [current.workbook.sheets[0].rows[0], current.workbook.sheets[0].rows[2], current.workbook.sheets[0].rows[1]].map(row => structuredClone(row));
  workbook.sheets[0].headerRow = 1; workbook.sheets[0].rows[2].cells[2].value = '';
  const edited = f.service.save(f.id, current.version, workbook);
  expect(f.repository.operation(f.id, f.patch('refill', '001', 'bad'))).toMatchObject({ state: 'resolve-required', reason: 'operator-edited' });
  expect(f.repository.operation(f.id, f.operation('select', { kind: 'patch', key: '001', values: { 'roster.notes': 'bad' }, selection: { sheetId: 'people', rowId: 'alice', expectedVersion: current.version } }))).toMatchObject({ reason: 'stale-selection' });
  expect(f.service.read(f.id)).toEqual(edited);
});
it('rolls back content, ownership and receipt together while retaining pending admission for recovery', () => {
  const f = fixture(), before = f.service.read(f.id);
  const owners = f.database.prepare('SELECT ownership_json FROM workbook_library').get();
  f.database.exec("CREATE TRIGGER injected BEFORE UPDATE OF receipt_json ON workbook_operations BEGIN SELECT RAISE(ABORT,'injected'); END");
  expect(() => f.repository.operation(f.id, f.patch('fill', '001', 'value'))).toThrow();
  expect(f.service.read(f.id)).toEqual(before);
  expect(f.database.prepare('SELECT ownership_json FROM workbook_library').get()).toEqual(owners);
  expect(f.repository.journal(f.id)).toHaveLength(1);
  f.database.exec('DROP TRIGGER injected'); f.repository.drain(f.id);
  expect(f.repository.journal(f.id).at(-1)?.state).toBe('applied');
});
it('retains typed-reader snapshots of requested keys with immutable wire dates and exact worksheet membership', () => {
  const f = fixture(); const snapshot = f.service.snapshot({ kind: 'selected-source', mode: 'keys', sheetId: 'people', expectedVersion: f.service.read(f.id).version, keyFieldId: 'eid', writableFields: [],  typeId: 'roster', libraryId: f.id, keys: ['001', 'absent'], fields: ['eid', 'fullName'] });
  expect(snapshot.rows[0]).toMatchObject({ key: '001', state: 'matched', matches: [{ sheetId: 'people', rowId: 'alice', values: { 'fullName': { type: 'date', value: '2000-01-01T00:00:00.000Z' } } }] });
  expect(snapshot.rows[1]).toEqual({ key: 'absent', state: 'missing', matches: [] });
  f.repository.operation(f.id, f.patch('fill', '001', 'new'));
  expect(snapshot.version).toBe(2); expect(Object.isFrozen(snapshot.rows[0].matches[0].values['fullName'])).toBe(true);
});
it.each(['digest', 'identity', 'receipt'] as const)('refuses corrupt stored workbook journal %s', corruption => {
  const f = fixture(); f.repository.operation(f.id, f.patch('first', '001', 'first')); f.repository.operation(f.id, f.patch('second', '001', 'second'));
  f.database.exec('DROP TRIGGER workbook_operations_immutable');
  if (corruption === 'digest') f.database.prepare("UPDATE workbook_operations SET digest='wrong' WHERE workbook_id=? AND operation_id='first'").run(f.id);
  else if (corruption === 'identity') f.database.prepare("UPDATE workbook_operations SET operation_id='foreign' WHERE workbook_id=? AND operation_id='first'").run(f.id);
  else f.database.prepare("UPDATE workbook_operations SET receipt_json=json_set(receipt_json,'$.version',99) WHERE workbook_id=? AND operation_id='first'").run(f.id);
  expect(() => validateWorkbookLibrary(f.database)).toThrow(expect.objectContaining({ code: 'WORKBOOK_STORAGE_CORRUPT' }));
});
it('reconciles manual Sync under the same writer and preserves managed cell metadata and operator intent', async () => {
  const f = fixture(); f.repository.operation(f.id, f.patch('fill', '001', 'relay'));
  const live = f.service.read(f.id), changed = structuredClone(live.workbook);
  changed.sheets[0].rows[1].cells[2] = { value: 'operator', numFmt: '@', fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF123456' } } };
  const edited = f.service.save(f.id, live.version, changed);
  const incoming = encodeSavedWorkbook(edited).workbook; incoming.sheets[0].rows[1].cells[2] = { value: 'remote' };
  const result = f.repository.operation(f.id, { operationId: 'sync', source: { kind: 'sync', syncId: 'sync' }, at, change: { kind: 'sync', expectedVersion: edited.version, workbook: incoming } });
  expect(result.state).toBe('applied'); expect(f.service.read(f.id).workbook.sheets[0].rows[1].cells[2]).toEqual(changed.sheets[0].rows[1].cells[2]);
  await expect(f.service.sync(f.id, 'unlinked', new AbortController().signal)).rejects.toMatchObject({ code: 'WORKBOOK_SYNC_LINK_REQUIRED' });
});
it('journals operator additions and keyed Sync changes after rows receive new import IDs', () => {
  const f = fixture();
  const current = f.service.read(f.id), expanded = structuredClone(current.workbook);
  expanded.sheets[0].rows.push({ id: 'carol', cells: [{ value: '003' }, { value: 'Carol' }, { value: '' }] });
  const saved = f.service.save(f.id, current.version, expanded);
  const saveChanges = f.repository.journal(f.id).at(-1)?.changes ?? [];
  expect(saveChanges).toContainEqual(expect.objectContaining({ key: '003', fieldId: 'fullName', oldValue: null, newValue: 'Carol' }));
  const incoming = encodeSavedWorkbook(saved).workbook;
  incoming.sheets[0].rows[1].id = 'import-bob';
  incoming.sheets[0].rows[1].cells = [{ value: '002' }, { value: 'Bobby' }, { value: '' }];
  incoming.sheets[0].rows[2].id = 'import-alice';
  incoming.sheets[0].rows[2].cells = [{ value: '001' }, { value: { type: 'date', value: IsoInstantSchema.parse('2000-01-01T00:00:00.000Z') } }, { value: '' }];
  incoming.sheets[0].rows.splice(3, 1);
  const receipt = f.repository.operation(f.id, { operationId: 'sync-reordered', source: { kind: 'sync', syncId: 'sync-reordered' }, at,
    change: { kind: 'sync', expectedVersion: saved.version, workbook: incoming } });
  expect(receipt.state).toBe('applied');
  expect(receipt.changes).toContainEqual(expect.objectContaining({ key: '002', fieldId: 'fullName', oldValue: 'Bob', newValue: 'Bobby' }));
  expect(receipt.changes).toContainEqual(expect.objectContaining({ key: '003', fieldId: 'fullName', oldValue: 'Carol', newValue: null }));
  expect(receipt.changes).not.toContainEqual(expect.objectContaining({ key: '001', fieldId: 'fullName', oldValue: null }));
});
it('adds the row key once whether or not the run repeats it in values', () => {
  const f = fixture();
  const add = (operationId: string, values: Record<string, string>) => f.operation(operationId,
    { kind: 'add', sheetId: 'people', rowId: operationId, key: '003', values });
  const first = f.repository.operation(f.id, add('new-row', { eid: '003', 'roster.notes': 'ready' }));
  expect(first.state).toBe('applied');
  expect(first.changes.filter(change => change.fieldId === 'eid')).toEqual([
    expect.objectContaining({ key: '003', oldValue: null, newValue: '003' }),
  ]);
  expect(f.repository.operation(f.id, add('second-row', { 'roster.notes': 'duplicate' }))).toMatchObject({ state: 'resolve-required', reason: 'duplicate-key' });
  expect(f.repository.operation(f.id, f.operation('bad-key', { kind: 'add', sheetId: 'people', rowId: 'bad-key', key: '004', values: { eid: 'wrong' } }))).toMatchObject({ state: 'refused', reason: 'invalid' });
  expect(f.service.read(f.id).workbook.sheets[0].rows).toHaveLength(4);
});
it('drains acknowledged durable admissions from two processes in FIFO order after an owned writer hold', async () => {
  const { fork } = await import('node:child_process');
  const { once } = await import('node:events');
  const { testProcessImport } = await import('../../support/compiled-process.js');
  const root = mkdtempSync(join(tmpdir(), 'relay-workbook-fifo-')); roots.push(root);
  const path = join(root, 'db.sqlite'), f = fixture(path);
  const peer = (op: WorkbookOperation) => fork(new URL('../../support/processes/workbook-queue-peer.ts', import.meta.url), [path, f.id, JSON.stringify(op)], { execArgv: ['--import', testProcessImport()], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const first = peer(f.patch('first-peer', '001', 'first'));
  const admission = z.object({ state: z.literal('admitted'), sequence: z.number().int().positive() }).strict();
  const admitted = async (child: ReturnType<typeof peer>) => {
    const message: unknown = (await once(child, 'message'))[0];
    return admission.parse(message);
  };
  const exited = async (child: ReturnType<typeof peer>) => {
    const code: unknown = (await once(child, 'exit'))[0];
    return z.number().int().nullable().parse(code);
  };
  let second: ReturnType<typeof peer> | undefined;
  try {
    const admitted1 = await admitted(first);
    second = peer(f.patch('second-peer', '001', 'second'));
    const admitted2 = await admitted(second);
    expect(admitted1.state).toBe('admitted'); expect(admitted2.state).toBe('admitted');
    expect(admitted1.sequence).toBeLessThan(admitted2.sequence);
    f.database.exec('BEGIN IMMEDIATE');
    const completed = Promise.all([exited(first), exited(second)]);
    first.send('drain'); second.send('drain');

    expect(f.database.prepare("SELECT COUNT(*) AS n FROM workbook_operations WHERE receipt_json IS NULL").get()?.n).toBe(2);
    f.database.exec('COMMIT');
    expect(await completed).toEqual([0, 0]);
    const receipts = f.repository.journal(f.id).slice(-2);
    expect(receipts.map(receipt => receipt.operationId)).toEqual(['first-peer', 'second-peer']);
    expect(receipts[1].changes[0]).toMatchObject({ oldValue: 'first', newValue: 'second' });
    expect(f.service.read(f.id).workbook.sheets[0].rows[1].cells[2].value).toBe('second');
  } finally {
    if (f.database.isTransaction) f.database.exec('ROLLBACK');
    for (const child of [first, second]) if (child && child.exitCode === null) { child.kill(); await once(child, 'exit'); }
  }
});

async function numericKeys() {
  const source = new Workbook();
  source.addWorksheet('People').addRows([['EID', 'Legal name', 'Notes'], [10800000, 'Alice', null], [10800001, 'Bob', null], ['00108', 'Padded', null]]);
  const bytes = writeXlsx(source), data = new ArrayBuffer(bytes.byteLength); new Uint8Array(data).set(bytes);
  const imported = await importWorkbook('Numeric.xlsx', data);
  const f = fixture();
  const saved = f.service.create({ ...imported, sheets: imported.sheets.map(sheet => ({ ...sheet, headerRow: 1,
    columnBindings: ['eid', 'fullName', 'roster.notes'].map((fieldId, column) => ({ id: `binding-${column}`, sourceColumn: column, sourceHeader: ['EID', 'Legal name', 'Notes'][column], fieldId, basis: 'manual' })) })) });
  f.service.operatorOperation(saved.libraryId, 'numeric-type', { kind: 'metadata', expectedVersion: 1, metadata: { typeId: 'roster', sharePoint: null } });
  return { ...f, id: saved.libraryId };
}
it('patches imported numeric keys, prevents adding an existing numeric key and journals its stable key', async () => {
  const f = await numericKeys(), before = f.service.read(f.id), sheet = before.workbook.sheets[0];
  expect(sheet.rows[1].cells[0].value).toBe(10800000);
  const result = f.repository.operation(f.id, f.patch('numeric-patch', '10800000', 'filled'));
  expect(result).toMatchObject({ state: 'applied', key: '10800000', changes: [{ key: '10800000', fieldId: 'roster.notes', oldValue: null, newValue: 'filled' }] });
  expect(f.service.read(f.id).workbook.sheets[0].rows[1].cells[2].value).toBe('filled');
  const current = f.service.read(f.id);
  expect(f.repository.operation(f.id, f.patch('numeric-patch', '10800000', 'filled'))).toEqual(result);
  expect(f.repository.operation(f.id, f.operation('numeric-add', { kind: 'add', sheetId: sheet.id, rowId: 'duplicate', key: '10800000', values: { 'roster.notes': 'new' } })))
    .toMatchObject({ state: 'resolve-required', reason: 'duplicate-key' });
  expect(f.service.read(f.id)).toEqual(current);
  const snapshot = f.service.snapshot({ kind: 'selected-source', mode: 'keys', sheetId: sheet.id, expectedVersion: f.service.read(f.id).version, keyFieldId: 'eid', writableFields: [], libraryId: f.id, typeId: 'roster', keys: ['10800000', '00108', '108'], fields: ['eid', 'fullName'] });
  expect(snapshot.rows).toEqual([
    { key: '10800000', state: 'matched', matches: [{ sheetId: sheet.id, rowId: sheet.rows[1].id, values: { eid: 10800000, 'fullName': 'Alice' } }] },
    { key: '00108', state: 'matched', matches: [{ sheetId: sheet.id, rowId: sheet.rows[3].id, values: { eid: '00108', 'fullName': 'Padded' } }] },
    { key: '108', state: 'missing', matches: [] },
  ]);
});
it('reconciles numeric keys across Sync reordering and retains Relay and operator ownership with keyed journal entries', async () => {
  const f = await numericKeys();
  expect(f.repository.operation(f.id, f.patch('numeric-fill', '10800000', 'relay'))).toMatchObject({ state: 'applied' });
  const current = f.service.read(f.id), edited = structuredClone(current.workbook);
  edited.sheets[0].rows[2].cells[2].value = 'operator';
  const saved = f.service.save(f.id, current.version, edited), incoming = encodeSavedWorkbook(saved).workbook;
  const sheet = incoming.sheets[0];
  sheet.rows = [sheet.rows[0], sheet.rows[2], sheet.rows[1], sheet.rows[3]].map((row, index) => ({ ...row, id: index === 0 ? row.id : `remote-${index}` }));
  sheet.rows[1].cells[2].value = 'remote-bob'; sheet.rows[2].cells[2].value = 'remote-alice';
  sheet.rows[2].cells[1].value = 'Alice remote';
  const result = f.repository.operation(f.id, { operationId: 'numeric-sync', source: { kind: 'sync', syncId: 'numeric-sync' }, at,
    change: { kind: 'sync', expectedVersion: saved.version, workbook: incoming } });
  expect(result).toMatchObject({ state: 'applied', changes: [{ key: '10800000', fieldId: 'fullName', oldValue: 'Alice', newValue: 'Alice remote' }] });
  const syncedRecord = f.service.read(f.id), synced = syncedRecord.workbook.sheets[0];
  expect(synced.rows[1].cells[2].value).toBe('operator'); expect(synced.rows[2].cells[2].value).toBe('relay');
  expect(f.repository.operation(f.id, f.patch('numeric-after-sync', '10800000', 'relay-next'))).toMatchObject({ state: 'applied' });
  expect(f.repository.operation(f.id, f.patch('numeric-operator-after-sync', '10800001', 'unsafe'))).toMatchObject({ state: 'resolve-required', reason: 'operator-edited' });
  const latest = f.service.read(f.id);
  expect(f.repository.operation(f.id, { operationId: 'numeric-sync', source: { kind: 'sync', syncId: 'numeric-sync' }, at,
    change: { kind: 'sync', expectedVersion: saved.version, workbook: incoming } })).toEqual(result);
  expect(f.service.read(f.id)).toEqual(latest);
});
it('refuses numeric/string key collisions across patch, add, snapshot and owned Sync', async () => {
  const f = await numericKeys();
  expect(f.repository.operation(f.id, f.patch('before-collision', '10800000', 'owned'))).toMatchObject({ state: 'applied' });
  const current = f.service.read(f.id), duplicate = structuredClone(current.workbook), sheet = duplicate.sheets[0];
  sheet.rows.push({ id: 'collision', cells: [{ value: '10800000' }, { value: 'Other' }, { value: null }] });
  const incoming = encodeSavedWorkbook({ ...current, workbook: duplicate }).workbook;
  expect(f.repository.operation(f.id, { operationId: 'collision-sync', source: { kind: 'sync', syncId: 'collision-sync' }, at,
    change: { kind: 'sync', expectedVersion: current.version, workbook: incoming } })).toMatchObject({ state: 'resolve-required', reason: 'sync-ambiguous' });
  expect(f.service.read(f.id)).toEqual(current);
  const saved = f.service.save(f.id, current.version, duplicate);
  expect(f.repository.operation(f.id, f.patch('collision-patch', '10800000', 'unsafe'))).toMatchObject({ state: 'resolve-required', reason: 'duplicate-key' });
  expect(f.repository.operation(f.id, f.operation('collision-add', { kind: 'add', sheetId: sheet.id, rowId: 'another', key: '10800000', values: { 'roster.notes': 'unsafe' } })))
    .toMatchObject({ state: 'resolve-required', reason: 'duplicate-key' });
  const snapshot = f.service.snapshot({ kind: 'selected-source', mode: 'keys', sheetId: sheet.id, expectedVersion: f.service.read(f.id).version, keyFieldId: 'eid', writableFields: [], libraryId: f.id, typeId: 'roster', keys: ['10800000'], fields: ['eid'] });
  expect(snapshot.rows[0]).toMatchObject({ state: 'ambiguous', matches: [{ values: { eid: 10800000 } }, { values: { eid: '10800000' } }] });
  expect(f.service.read(f.id)).toEqual(saved);
});
it('validates proposed numeric key cells through the same stable identity without rewriting raw values', async () => {
  const f = await numericKeys(), sheet = f.service.read(f.id).workbook.sheets[0];
  expect(f.repository.operation(f.id, f.operation('numeric-new', { kind: 'add', sheetId: sheet.id, rowId: 'new', key: '10800002', values: { eid: 10800002, 'roster.notes': 'new' } })))
    .toMatchObject({ state: 'applied' });
  expect(f.service.read(f.id).workbook.sheets[0].rows.at(-1)?.cells[0].value).toBe(10800002);
  expect(f.repository.operation(f.id, f.operation('numeric-wrong', { kind: 'add', sheetId: sheet.id, rowId: 'wrong', key: '10800003', values: { eid: 999, 'roster.notes': 'unsafe' } })))
    .toMatchObject({ state: 'refused', reason: 'invalid' });
});

it('does not treat booleans, dates, blanks or null as canonical string keys', async () => {
  const f = await numericKeys(), current = f.service.read(f.id), edited = structuredClone(current.workbook);
  edited.sheets[0].rows[1].cells[0].value = true;
  edited.sheets[0].rows[2].cells[0].value = new Date('2026-01-01T00:00:00.000Z');
  edited.sheets[0].rows[3].cells[0].value = null;
  edited.sheets[0].rows.push({ id: 'blank-key', cells: [{ value: '' }, { value: 'Blank' }, { value: null }] });
  f.service.save(f.id, current.version, edited);
  const snapshot = f.service.snapshot({ kind: 'selected-source', mode: 'keys', sheetId: edited.sheets[0].id, expectedVersion: f.service.read(f.id).version, keyFieldId: 'eid', writableFields: [], libraryId: f.id, typeId: 'roster', keys: ['true', '2026-01-01T00:00:00.000Z', 'null'], fields: ['eid'] });
  expect(snapshot.rows).toEqual(['true', '2026-01-01T00:00:00.000Z', 'null'].map(key => ({ key, state: 'missing', matches: [] })));
});

it.each([
  { kind: 'malformed JSON', address: 'invalid-json-ownership', cause: SyntaxError, protection: 'none' },
  { kind: 'invalid tuple', address: '["people","alice",42]', cause: z.ZodError, protection: 'none' },
  { kind: 'malformed JSON', address: 'invalid-json-ownership', cause: SyntaxError, protection: 'owner' },
  { kind: 'invalid tuple', address: '["people","alice",42]', cause: z.ZodError, protection: 'owner and witness' },
])('rolls back header Save settlement for $kind in a stored ownership address with protection $protection', ({ address, cause, protection }) => {
  const f = fixture(undefined, true);
  if (protection === 'owner and witness')
    expect(f.repository.operation(f.id, f.patch('owned', '001', 'protected')).state).toBe('applied');
  const valid = protection === 'none' ? {} : { '["people","alice","roster.notes"]': { owner: 'operator' } };
  const ownership = JSON.stringify({ ...valid, [address]: { owner: 'operator' } });
  f.database.prepare('UPDATE workbook_library SET ownership_json=? WHERE id=?').run(ownership, f.id);
  const master = f.database.prepare('SELECT * FROM workbook_library WHERE id=?');
  const before = master.get(f.id);
  const state = f.repository.libraryState(f.id);
  const journal = f.repository.journal(f.id);
  const { workbook, version } = f.service.read(f.id);
  const edited = structuredClone(workbook);
  Object.assign(edited.sheets[0], { headerRow: 3, sourceHeaderRow: 3 });
  assert.throws(() => f.service.save(f.id, version, edited), (error: unknown) =>
    error instanceof WorkbookLibraryError && error.name === 'WorkbookLibraryError'
    && error.code === 'WORKBOOK_STORAGE_CORRUPT' && error.cause instanceof cause);
  expect(master.get(f.id)).toEqual(before);
  expect(f.repository.libraryState(f.id)).toEqual(state);
  expect(f.repository.journal(f.id)).toEqual(journal);
  expect(f.service.hasQueuedOperation(f.id)).toBe(true);
});

it('refuses Save when a repeated header hides a keyed edit but allows the same move on unprotected rows', () => {
  const f = fixture(undefined, true);
  expect(f.repository.operation(f.id, f.patch('owned', '001', 'protected')).state).toBe('applied');
  const record = f.service.read(f.id);
  const owners = f.database.prepare('SELECT ownership_json FROM workbook_library WHERE id=?');
  const original = owners.get(f.id);
  const revision = f.repository.libraryState(f.id).revision;
  const header = { headerRow: 3, sourceHeaderRow: 3 };
  const edited = structuredClone(record.workbook);
  Object.assign(edited.sheets[0], header);
  expect(() => f.service.save(f.id, record.version, edited)).toThrow(expect.objectContaining({ code: 'WORKBOOK_INVALID' }));
  expect(f.repository.journal(f.id).at(-1)).toMatchObject({
    state: 'refused', reason: 'invalid', version: record.version, changes: [], source: { kind: 'operator' },
  });
  expect(f.service.hasQueuedOperation(f.id)).toBe(false);
  const current = f.service.read(f.id);
  expect(current).toEqual(record);
  expect(f.repository.libraryState(f.id).revision).toBe(revision);
  expect(owners.get(f.id)).toEqual(original);
  expect(workbookMatches(encodeSavedWorkbook(current).workbook, 'eid', '001').map(match => match.rowId)).toEqual(['alice']);

  const control = fixture(undefined, true);
  const { workbook: originalWorkbook, version } = control.service.read(control.id);
  const workbook = structuredClone(originalWorkbook);
  Object.assign(workbook.sheets[0], header);
  control.service.save(control.id, version, workbook);
  expect(control.service.read(control.id)).toEqual(expect.objectContaining({ version: version + 1, workbook }));
});
