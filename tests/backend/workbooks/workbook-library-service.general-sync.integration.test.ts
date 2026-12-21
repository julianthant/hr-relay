import { expect, it } from 'vitest';
import { encodeSavedWorkbook } from '../../../src/models/dashboard/workbooks.js';
import { at, masterWorkbookFixture } from "./master-workbook.js";

const { open } = masterWorkbookFixture();

function generalFixture() {
  const f = open();
  const saved = f.service.create({ name: 'General.xlsx', themes: [], hasFormulas: false,
    sheets: [{ id: 'people', name: 'People', width: 3, hidden: [], headerRow: 1,
      columnBindings: ['email', 'roster.result', 'roster.notes'].map((fieldId, index) => ({ id: `field-${index}`,
        sourceColumn: index, sourceHeader: fieldId, fieldId, basis: 'manual' })),
      rows: [{ id: 'header', cells: ['email', 'roster.result', 'roster.notes'].map(value => ({ value })) },
        { id: 'alice', cells: [{ value: 'alice@example.test' }, { value: null }, { value: null }] },
        { id: 'bob', cells: [{ value: 'bob@example.test' }, { value: null }, { value: null }] }] }] });
  const captured = (operationId: string) => ({ operationId, at,
    source: { kind: 'run-reference' as const, runId: '10000000-0000-4000-8000-000000000001', referenceDigest: 'a'.repeat(64),
      authority: { contentRevision: 1, sheetId: 'people', keyFieldId: 'email',
        requiredFields: ['email', 'roster.result', 'roster.notes'], writableFields: ['roster.result'] } },
    change: { kind: 'patch' as const, key: 'alice@example.test', values: { 'roster.result': 'complete' },
      expectedVersion: 1, selection: { sheetId: 'people', rowId: 'alice', expectedVersion: 1 } } });
  return { ...f, id: saved.libraryId, captured };
}
it('syncs General mapped rows only with captured key proof and retains operator cells across reordered IDs and headers', () => {
  const f = generalFixture();
  expect(f.repository.operation(f.id, f.captured('captured-fill'))).toMatchObject({ state: 'applied' });
  const filled = f.service.read(f.id), edited = structuredClone(filled.workbook);
  edited.sheets[0].rows[1].cells[2].value = 'operator';
  const saved = f.service.save(f.id, filled.version, edited), incoming = encodeSavedWorkbook(saved).workbook;
  const sheet = incoming.sheets[0];
  sheet.rows = [sheet.rows[0], sheet.rows[2], sheet.rows[1]].map((row, index) => ({ ...row, id: `remote-${index}` }));
  sheet.rows.forEach(row => { row.cells = [row.cells[2], row.cells[0], row.cells[1]]; });
  delete sheet.columnBindings;
  sheet.rows[2].cells[0].value = 'remote-note'; sheet.rows[2].cells[2].value = 'remote-result';
  const operation = { operationId: 'general-sync', source: { kind: 'sync' as const, syncId: 'general-sync' }, at,
    change: { kind: 'sync' as const, expectedVersion: saved.version, workbook: incoming } };
  expect(f.repository.operation(f.id, operation)).toMatchObject({ state: 'applied' });
  const synced = f.service.read(f.id);
  expect(synced.workbook.sheets[0].rows[2].cells.map(cell => cell.value)).toEqual(['operator', 'alice@example.test', 'complete']);
  expect(f.repository.operation(f.id, operation)).toMatchObject({ state: 'applied' });
  expect(f.service.read(f.id)).toEqual(synced);
});
it('refuses General owned sync when a captured key is removed or duplicated without changing the workbook', () => {
  const f = generalFixture(); f.repository.operation(f.id, f.captured('captured-fill'));
  const before = f.service.read(f.id);
  for (const [id, mutate] of [
    ['removed', (workbook: ReturnType<typeof encodeSavedWorkbook>['workbook']) => { workbook.sheets[0].rows[1].cells[0].value = 'other@example.test'; }],
    ['duplicate', (workbook: ReturnType<typeof encodeSavedWorkbook>['workbook']) => { workbook.sheets[0].rows[2].cells[0].value = 'alice@example.test'; }],
  ] as const) {
    const incoming = encodeSavedWorkbook(before).workbook; delete incoming.sheets[0].columnBindings; mutate(incoming);
    expect(f.repository.operation(f.id, { operationId: `general-${id}`, source: { kind: 'sync', syncId: id }, at,
      change: { kind: 'sync', expectedVersion: before.version, workbook: incoming } })).toMatchObject({ state: 'resolve-required', reason: 'sync-ambiguous' });
    expect(f.service.read(f.id)).toEqual(before);
  }
});
it('refuses moving an operator-owned Notes binding and keeps the original edit through subsequent Sync', () => {
  const f = generalFixture();
  expect(f.repository.operation(f.id, f.captured('captured-fill')).state).toBe('applied');
  const filled = f.service.read(f.id), edited = structuredClone(filled.workbook);
  edited.sheets[0].rows[1].cells[2].value = 'operator-note';
  const saved = f.service.save(f.id, filled.version, edited), remapped = structuredClone(saved.workbook);
  const bindings = remapped.sheets[0].columnBindings;
  if (!bindings) throw new Error('Expected saved bindings');
  bindings[1].fieldId = 'roster.notes';
  bindings[2].fieldId = null;
  bindings[2].basis = 'unmapped';
  expect(() => f.service.save(f.id, saved.version, remapped)).toThrow(expect.objectContaining({ code: 'WORKBOOK_INVALID' }));
  expect(f.service.read(f.id)).toEqual(saved);

  const incoming = encodeSavedWorkbook(saved).workbook, remote = incoming.sheets[0];
  delete remote.columnBindings;
  remote.rows[1].id = 'remote-alice';
  remote.rows[1].cells[1].value = 'remote-result';
  remote.rows[1].cells[2].value = 'remote-note';
  expect(f.repository.operation(f.id, { operationId: 'sync-after-remap', source: { kind: 'sync', syncId: 'sync-after-remap' }, at,
    change: { kind: 'sync', expectedVersion: saved.version, workbook: incoming } })).toMatchObject({ state: 'applied', version: saved.version + 1 });
  const synced = f.service.read(f.id).workbook.sheets[0];
  expect(synced.columnBindings).toEqual(saved.workbook.sheets[0].columnBindings);
  expect(synced.rows[1].cells.map(cell => cell.value)).toEqual(['alice@example.test', 'complete', 'operator-note']);
});
it('restores a verified missing output header and keeps unrelated new sheets unmapped in General Sync', () => {
  const f = generalFixture(); f.repository.operation(f.id, f.captured('captured-fill'));
  const before = f.service.read(f.id), incoming = encodeSavedWorkbook(before).workbook;
  const sheet = incoming.sheets[0]; delete sheet.columnBindings;
  sheet.rows.forEach(row => { row.cells.splice(1, 1); }); sheet.width = 2;
  incoming.sheets.push({ id: 'remote-extra', name: 'Remote extra', width: 1, hidden: [],
    rows: [{ id: 'extra-header', cells: [{ value: 'Unmapped' }] }, { id: 'extra-row', cells: [{ value: 'remote' }] }] });
  const result = f.repository.operation(f.id, { operationId: 'missing-output-sync', source: { kind: 'sync', syncId: 'missing-output-sync' }, at,
    change: { kind: 'sync', expectedVersion: before.version, workbook: incoming } });
  expect(result.state).toBe('applied');
  const after = f.service.read(f.id).workbook;
  expect(after.sheets[0].columnBindings?.find(binding => binding.fieldId === 'roster.result')?.sourceHeader).toBe('roster.result');
  expect(after.sheets[0].rows[1].cells.at(-1)?.value).toBe('complete');
  expect(after.sheets[1].columnBindings).toBeUndefined();
});
it('refuses scoped Sync when two differently keyed old rows would merge into one incoming row', () => {
  const f = open();
  const saved = f.service.create({ name: 'Dual keys.xlsx', themes: [], hasFormulas: false,
    sheets: [{ id: 'people', name: 'People', width: 4, hidden: [], headerRow: 1,
      columnBindings: ['email', 'eid', 'roster.result', 'roster.notes'].map((fieldId, index) => ({ id: `field-${index}`,
        sourceColumn: index, sourceHeader: fieldId, fieldId, basis: 'manual' })),
      rows: [{ id: 'header', cells: ['email', 'eid', 'roster.result', 'roster.notes'].map(value => ({ value })) },
        { id: 'alice', cells: [{ value: 'alice@example.test' }, { value: '001' }, { value: null }, { value: null }] },
        { id: 'bob', cells: [{ value: 'bob@example.test' }, { value: '002' }, { value: null }, { value: null }] }] }] });
  const fill = (operationId: string, rowId: string, { keyFieldId, key, field, expectedVersion }: { keyFieldId: string; key: string; field: string; expectedVersion: number }) => ({
    operationId, at, source: { kind: 'run-reference' as const, runId: '10000000-0000-4000-8000-000000000001', referenceDigest: 'a'.repeat(64),
      authority: { contentRevision: 1, sheetId: 'people', keyFieldId,
        requiredFields: ['email', 'eid', 'roster.result', 'roster.notes'], writableFields: [field] } },
    change: { kind: 'patch' as const, key, values: { [field]: operationId }, expectedVersion,
      selection: { sheetId: 'people', rowId, expectedVersion } } });
  expect(f.repository.operation(saved.libraryId, fill('alice-result', 'alice', { keyFieldId: 'email', key: 'alice@example.test', field: 'roster.result', expectedVersion: 1 }))).toMatchObject({ state: 'applied' });
  expect(f.repository.operation(saved.libraryId, fill('bob-notes', 'bob', { keyFieldId: 'eid', key: '002', field: 'roster.notes', expectedVersion: 2 }))).toMatchObject({ state: 'applied' });
  const before = f.service.read(saved.libraryId), incoming = encodeSavedWorkbook(before).workbook;
  delete incoming.sheets[0].columnBindings;
  incoming.sheets[0].rows[1].cells[1].value = '002';
  incoming.sheets[0].rows[2].cells[1].value = '001';
  expect(f.repository.operation(saved.libraryId, { operationId: 'collision-sync', source: { kind: 'sync', syncId: 'collision-sync' }, at,
    change: { kind: 'sync', expectedVersion: before.version, workbook: incoming } })).toMatchObject({ state: 'resolve-required', reason: 'sync-ambiguous' });
  expect(f.service.read(saved.libraryId)).toEqual(before);
});
