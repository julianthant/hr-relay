import { expect, it } from 'vitest';
import { encodeSavedWorkbook } from '../../../src/models/dashboard/workbooks.js';
import { at, masterWorkbookFixture } from "./master-workbook.js";

const { open } = masterWorkbookFixture();

function generalFixture(outputHeader: string | number | Date = 'roster.result') {
  const f = open();
  const sourceHeader = outputHeader instanceof Date ? outputHeader.toISOString().slice(0, 10) : String(outputHeader);
  const saved = f.service.create({ name: 'General.xlsx', themes: [], hasFormulas: false,
    sheets: [{ id: 'people', name: 'People', width: 3, hidden: [], headerRow: 1,
      columnBindings: ['email', 'roster.result', 'roster.notes'].map((fieldId, index) => ({ id: `field-${index}`,
        sourceColumn: index, sourceHeader: index === 1 ? sourceHeader : fieldId, fieldId, basis: 'manual' })),
      rows: [{ id: 'header', cells: [{ value: 'email' },
        { value: outputHeader, ...(typeof outputHeader === 'number' ? { numFmt: '0000' } : {}) }, { value: 'roster.notes' }] },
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
it.each(['General', 'keyed'] as const)('refuses %s Sync when source values swap between identical owned and unowned headers', type => {
  const f = open();
  const created = f.service.create({ name: 'Duplicate notes.xlsx', themes: [], hasFormulas: false,
    sheets: [{ id: 'people', name: 'People', width: 4, hidden: [], headerRow: 1,
      columnBindings: [
        { id: 'key', sourceColumn: 0, sourceHeader: 'Employee ID', fieldId: 'eid', basis: 'manual' },
        { id: 'result', sourceColumn: 1, sourceHeader: 'Result', fieldId: 'roster.result', basis: 'manual' },
        { id: 'first-note', sourceColumn: 2, sourceHeader: 'Notes', fieldId: 'roster.otherNotes', basis: 'manual' },
        { id: 'second-note', sourceColumn: 3, sourceHeader: 'Notes', fieldId: 'roster.notes', basis: 'manual' },
      ], rows: [
        { id: 'header', cells: ['Employee ID', 'Result', 'Notes', 'Notes'].map(value => ({ value })) },
        { id: 'person', cells: ['synthetic-001', null, 'source-left', 'source-right'].map(value => ({ value })) },
      ] }] });
  const id = created.libraryId;
  if (type === 'General') {
    expect(f.repository.operation(id, { operationId: 'capture-key', at,
      source: { kind: 'run-reference', runId: '10000000-0000-4000-8000-000000000001', referenceDigest: 'a'.repeat(64),
        authority: { contentRevision: 1, sheetId: 'people', keyFieldId: 'eid', requiredFields: ['eid', 'roster.result'], writableFields: ['roster.result'] } },
      change: { kind: 'patch', key: 'synthetic-001', values: { 'roster.result': 'complete' }, expectedVersion: 1,
        selection: { sheetId: 'people', rowId: 'person', expectedVersion: 1 } } })).toMatchObject({ state: 'applied' });
  } else {
    f.service.putType({ id: 'keyed', name: 'Keyed', keyFieldId: 'eid', fields: ['eid', 'roster.result', 'roster.otherNotes', 'roster.notes'], defaultWorkbookId: null });
    expect(f.service.operatorOperation(id, 'select-keyed', { kind: 'metadata', expectedVersion: 1,
      metadata: { typeId: 'keyed', sharePoint: null } })).toMatchObject({ state: 'applied' });
  }
  const current = f.service.read(id), edited = structuredClone(current.workbook);
  edited.sheets[0].rows[1].cells[3].value = 'operator-note';
  const saved = f.service.save(id, current.version, edited);
  expect(f.service.journal(id).at(-1)?.changes).toEqual([expect.objectContaining({ fieldId: 'roster.notes', oldValue: 'source-right', newValue: 'operator-note' })]);
  const cleared = structuredClone(saved.workbook), binding = cleared.sheets[0].columnBindings?.[2];
  if (binding === undefined) throw new Error('Expected first Notes binding');
  binding.fieldId = null;
  binding.basis = 'unmapped';
  const before = f.service.save(id, saved.version, cleared), incoming = encodeSavedWorkbook(created).workbook;
  expect(f.service.journal(id).at(-1)?.changes).toEqual([]);
  const sheet = incoming.sheets[0], row = sheet.rows[1];
  delete sheet.columnBindings;
  row.id = 'incoming-person';
  row.cells = [row.cells[0], row.cells[1], row.cells[3], row.cells[2]];
  const persisted = f.database.prepare('SELECT ownership_json, sync_context_json FROM workbook_library WHERE id=?');
  const ownership = persisted.get(id), state = f.repository.libraryState(id), journal = f.service.journal(id);
  const operation = { operationId: 'swapped-notes', at, source: { kind: 'sync' as const, syncId: 'swapped-notes' },
    change: { kind: 'sync' as const, expectedVersion: before.version, workbook: incoming } };
  const receipt = f.repository.operation(id, operation);
  expect(receipt).toMatchObject({ state: 'resolve-required', reason: 'sync-ambiguous', version: before.version, changes: [] });
  expect(f.service.read(id)).toEqual(before);
  expect(persisted.get(id)).toEqual(ownership);
  expect(f.repository.libraryState(id)).toEqual(state);
  expect(f.repository.operation(id, operation)).toEqual(receipt);
  expect(f.service.journal(id)).toEqual([...journal, receipt]);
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
it('refuses duplicate witnessed key headers at the saved source row before binding a later row', () => {
  const f = generalFixture();
  expect(f.repository.operation(f.id, f.captured('captured-fill'))).toMatchObject({ state: 'applied' });
  const before = f.service.read(f.id), incoming = encodeSavedWorkbook(before).workbook;
  const sheet = incoming.sheets[0];
  delete sheet.columnBindings;
  sheet.rows.unshift({ id: 'duplicate-header', cells: ['email', 'email', 'roster.notes'].map(value => ({ value })) });
  expect(f.repository.operation(f.id, { operationId: 'duplicate-key-header', at,
    source: { kind: 'sync', syncId: 'duplicate-key-header' },
    change: { kind: 'sync', expectedVersion: before.version, workbook: incoming },
  })).toMatchObject({ state: 'resolve-required', reason: 'sync-ambiguous', version: before.version, changes: [] });
  expect(f.service.read(f.id)).toEqual(before);
});
it('refuses shifted numeric key header ambiguity and keeps the operator note through a uniquely proved shift', () => {
  const f = open();
  const created = f.service.create({ name: 'Numeric header.xlsx', themes: [], hasFormulas: false,
    sheets: [{ id: 'people', name: 'People', width: 2, hidden: [], headerRow: 1, sourceHeaderRow: 1,
      columnBindings: [
        { id: 'key', sourceColumn: 0, sourceHeader: '7', fieldId: 'eid', basis: 'manual' },
        { id: 'notes', sourceColumn: 1, sourceHeader: 'Notes', fieldId: 'roster.notes', basis: 'manual' },
      ],
      rows: [{ id: 'header', sourceRow: 1, cells: [{ value: 7 }, { value: 'Notes' }] },
        { id: 'person', sourceRow: 2, cells: [{ value: 123 }, { value: 'original' }] }] }] });
  const id = created.libraryId;
  f.service.putType({ id: 'keyed', name: 'Keyed', keyFieldId: 'eid', fields: ['eid', 'roster.notes'], defaultWorkbookId: null });
  expect(f.service.operatorOperation(id, 'select-numeric-key', { kind: 'metadata', expectedVersion: created.version,
    metadata: { typeId: 'keyed', sharePoint: null } })).toMatchObject({ state: 'applied', version: created.version + 1 });
  const typed = f.service.read(id), edited = structuredClone(typed.workbook);
  edited.sheets[0].rows[1].cells[1].value = 'operator-note';
  const before = f.service.save(id, typed.version, edited), incoming = encodeSavedWorkbook(before).workbook;
  const sheet = incoming.sheets[0];
  delete sheet.columnBindings;
  delete sheet.headerRow;
  delete sheet.sourceHeaderRow;
  const sync = (operationId: string, rows: (string | number | null)[][]) => {
    sheet.rows = rows.map((values, index) => ({ id: `incoming-${index}`, sourceRow: index + 1,
      cells: values.map(value => ({ value })) }));
    return f.repository.operation(id, { operationId, at, source: { kind: 'sync', syncId: operationId },
      change: { kind: 'sync', expectedVersion: before.version, workbook: incoming } });
  };
  for (const [operationId, [left, right]] of [
    ['shifted-duplicate', [7, 7]], ['shifted-duplicate-label', ['7', '7']], ['shifted-competing-row', [7, 'Notes']],
  ] as const) {
    expect(sync(operationId, [['Preamble', null], [left, right], [7, 'ordinary'], [123, 'incoming']]))
      .toMatchObject({ state: 'resolve-required', reason: 'sync-ambiguous', version: before.version, changes: [] });
    expect(f.service.read(id)).toEqual(before);
  }
  expect(sync('shifted-unique', [['Preamble', null], ['Notes', 7], [7, 7], ['incoming', 123]]))
    .toMatchObject({ state: 'applied', version: before.version + 1 });
  const synced = f.service.read(id).workbook.sheets[0];
  expect(synced).toMatchObject({ headerRow: 2, sourceHeaderRow: 2, width: 2 });
  expect(synced.columnBindings?.map(binding => binding.fieldId)).toEqual(['roster.notes', 'eid']);
  expect(synced.rows.map(row => row.cells.map(cell => cell.value)))
    .toEqual([['Preamble', null], ['Notes', 7], [7, 7], ['operator-note', 123]]);
});
it.each(['clear', 'move'])('refuses an attempt to %s an operator-owned Notes binding and keeps the original edit through subsequent Sync', kind => {
  const f = generalFixture();
  expect(f.repository.operation(f.id, f.captured('captured-fill')).state).toBe('applied');
  const filled = f.service.read(f.id), edited = structuredClone(filled.workbook);
  edited.sheets[0].rows[1].cells[2].value = 'operator-note';
  const saved = f.service.save(f.id, filled.version, edited), remapped = structuredClone(saved.workbook);
  const bindings = remapped.sheets[0].columnBindings;
  if (!bindings) throw new Error('Expected saved bindings');
  if (kind === 'move') bindings[1].fieldId = 'roster.notes';
  bindings[2].fieldId = null;
  bindings[2].basis = 'unmapped';
  expect(() => f.service.save(f.id, filled.version, remapped)).toThrow(expect.objectContaining({ code: 'WORKBOOK_VERSION_CONFLICT' }));
  const message: unknown = expect.stringMatching(/Reload saved columns by discarding the unsaved changes and reopening the spreadsheet\. Keep fields with saved edits or captured keys on their original columns\. If you cannot verify a cleared field’s original column, keep this spreadsheet and import a verified source separately\./u);
  expect(() => f.service.save(f.id, saved.version, remapped)).toThrow(expect.objectContaining({ code: 'WORKBOOK_MAPPING_SAVE_REFUSED', message }));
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
it.each(['General', 'keyed'] as const)('keeps the original typed header and owned cell when %s Sync omits and returns an output column', type => {
  const f = generalFixture(123);
  if (type === 'General') {
    expect(f.repository.operation(f.id, f.captured('captured-typed-output'))).toMatchObject({ state: 'applied', version: 2 });
  } else {
    f.service.putType({ id: 'keyed', name: 'Keyed', keyFieldId: 'email', fields: ['email', 'roster.result'], defaultWorkbookId: null });
    expect(f.service.operatorOperation(f.id, 'select-keyed', { kind: 'metadata', expectedVersion: 1,
      metadata: { typeId: 'keyed', sharePoint: null } })).toMatchObject({ state: 'applied', version: 2 });
    const edited = structuredClone(f.service.read(f.id).workbook);
    edited.sheets[0].rows[1].cells[1].value = 'complete';
    expect(f.service.save(f.id, 2, edited).version).toBe(3);
  }
  const saved = f.service.read(f.id), initial = saved.workbook.sheets[0];
  const full = encodeSavedWorkbook(saved).workbook, header = initial.rows[0].cells[1];
  delete full.sheets[0].columnBindings;
  full.sheets[0].rows[1].cells[1].value = 'remote-result';
  const omitted = structuredClone(full);
  omitted.sheets[0].width--;
  omitted.sheets[0].rows.forEach(row => { row.cells.splice(1, 1); });
  const sync = (id: string, version: number, workbook: typeof full) =>
    f.repository.operation(f.id, { operationId: id, at, source: { kind: 'sync', syncId: id },
      change: { kind: 'sync', expectedVersion: version, workbook } });
  expect(sync('omit-typed-output', saved.version, omitted)).toMatchObject({ state: 'applied', version: saved.version + 1 });
  const afterOmission = f.service.read(f.id), sheet = afterOmission.workbook.sheets[0];
  expect(sheet.columnBindings?.[2]).toEqual(initial.columnBindings?.[1]);
  expect(sheet.rows[0].cells[2]).toEqual(header);
  expect(sheet.rows[1].cells[2].value).toBe('complete');
  const textHeader = structuredClone(full);
  textHeader.sheets[0].rows[0].cells[1].value = '123';
  expect(sync('return-text-output', afterOmission.version, textHeader))
    .toMatchObject({ state: 'resolve-required', reason: 'sync-ambiguous', version: afterOmission.version, changes: [] });
  expect(f.service.read(f.id)).toEqual(afterOmission);
  const appended = structuredClone(full);
  appended.sheets[0].rows.forEach((row, index) => {
    row.id = `return-${index}`;
    row.sourceRow = index + 1;
    row.cells = [row.cells[0], row.cells[2], row.cells[1]];
  });
  appended.sheets[0].rows[1].cells[1].value = 'remote-note';
  expect(sync('return-appended-output', afterOmission.version, appended)).toMatchObject({ state: 'applied', version: saved.version + 2 });
  const afterAppended = f.service.read(f.id), exact = afterAppended.workbook.sheets[0];
  expect(exact.columnBindings).toEqual(sheet.columnBindings?.map((binding, sourceColumn) => ({ ...binding, sourceColumn })));
  expect(exact).toMatchObject({ headerRow: 1, sourceHeaderRow: 1, width: 3 });
  expect(exact.rows[0].cells[2]).toEqual(header);
  expect(exact.rows[1]).toMatchObject({ id: 'return-1', sourceRow: 2,
    cells: [{ value: 'alice@example.test' }, { value: 'remote-note' }, { value: 'complete' }] });
  expect(sync('restore-original-order', afterAppended.version, full)).toMatchObject({ state: 'applied', version: saved.version + 3 });
  const returned = f.service.read(f.id).workbook.sheets[0];
  expect(returned.columnBindings).toEqual(initial.columnBindings);
  expect(returned.rows[0].cells[1]).toEqual(header);
  expect(returned.rows[1].cells[1].value).toBe('complete');
});
it('syncs an owned legacy date header only to its unique typed match after the sheet widens', () => {
  const date = new Date('2026-01-01T00:00:00.000Z');
  const f = generalFixture(date);
  expect(f.repository.operation(f.id, f.captured('fill-date-output'))).toMatchObject({ state: 'applied', version: 2 });
  const before = f.service.read(f.id), incoming = encodeSavedWorkbook(before).workbook;
  const remote = incoming.sheets[0];
  const dateCell = remote.rows[0].cells[1];
  delete remote.columnBindings;
  remote.width++;
  remote.rows[0].cells.splice(1, 0, { value: '2026-01-01' });
  remote.rows[1].cells.splice(1, 1, { value: 'remote-text' }, { value: 'remote-date' });
  remote.rows[2].cells.splice(1, 0, { value: null });
  const sync = (id: string, workbook: typeof incoming) => f.repository.operation(f.id, {
    operationId: id, source: { kind: 'sync', syncId: id }, at,
    change: { kind: 'sync', expectedVersion: before.version, workbook },
  });
  for (const [id, headers] of [
    ['text-only', [{ value: '2026-01-01' }, { value: 'Other' }]],
    ['duplicate-date', [dateCell, dateCell]],
  ] as const) {
    const ambiguous = structuredClone(incoming);
    ambiguous.sheets[0].rows[0].cells.splice(1, 2, ...headers);
    expect(sync(id, ambiguous)).toMatchObject({ state: 'resolve-required', reason: 'sync-ambiguous', version: before.version, changes: [] });
    expect(f.service.read(f.id)).toEqual(before);
  }
  expect(sync('unique-date', incoming)).toMatchObject({ state: 'applied', version: before.version + 1 });
  const synced = f.service.read(f.id).workbook.sheets[0];
  expect(synced.columnBindings?.[1]).toMatchObject({ sourceHeader: '2026-01-01', fieldId: null });
  expect(synced.columnBindings?.[2]).toEqual({ ...before.workbook.sheets[0].columnBindings?.[1], sourceColumn: 2 });
  expect(synced.rows[0].cells[2].value).toEqual(date);
  expect(synced.rows[1].cells.map(cell => cell.value)).toEqual(['alice@example.test', 'remote-text', 'complete', null]);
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
