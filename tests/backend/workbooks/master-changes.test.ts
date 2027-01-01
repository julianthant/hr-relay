import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { applyMasterChange, WorkbookOwnershipSchema, type WorkbookOwnership } from '../../../src/backend/workbooks/master-changes.js';
import { WorkbookLibraryError } from '../../../src/backend/workbooks/workbook-library-error.js';
import { decodeEditableWorkbook, EditableWorkbookWireSchema, encodeEditableWorkbook, WorkbookOperationSchema } from '../../../src/models/dashboard/workbooks.js';
import { ERROR_CATALOG } from '../../../src/models/failures/error-catalog.js';
import { initializeMissingColumnBindings } from '../../../src/rules/spreadsheets/column-mapping.js';
function syncInput(ownership: WorkbookOwnership = {}) {
  const workbook = EditableWorkbookWireSchema.parse({
    libraryId: 'synthetic-library', name: 'Synthetic.xlsx', themes: [], hasFormulas: false,
    sheets: [{ id: 'people', name: 'People', width: 2, hidden: [], headerRow: 1,
      columnBindings: [
        { id: 'key', sourceColumn: 0, sourceHeader: 'Key', fieldId: 'eid', basis: 'manual' },
        { id: 'notes', sourceColumn: 1, sourceHeader: 'Notes', fieldId: 'roster.notes', basis: 'manual' },
      ],
      rows: [
        { id: 'header', cells: [{ value: 'Key' }, { value: 'Notes' }] },
        { id: 'first', cells: [{ value: 'synthetic-a' }, { value: 'operator-note' }] },
        { id: 'second', cells: [{ value: 'synthetic-b' }, { value: null }] },
      ],
    }],
  });
  const incoming = structuredClone(workbook);
  delete incoming.sheets[0].columnBindings;
  incoming.sheets[0].rows.forEach((row, index) => { row.id = `incoming-${index}`; });
  incoming.sheets[0].rows[1].cells[1].value = 'remote-note';
  const operation = WorkbookOperationSchema.parse({
    operationId: 'synthetic-sync', source: { kind: 'sync', syncId: 'synthetic-sync' },
    at: '2026-11-02T00:00:00.000Z', change: { kind: 'sync', expectedVersion: 1, workbook: incoming },
  });
  return { workbook, version: 1, ownership: WorkbookOwnershipSchema.parse(ownership), type: undefined,
    operation, libraryId: 'synthetic-library', sequence: 1,
    context: { captured: true, witnesses: [{ sheetId: 'people', rowId: 'first', keyFieldId: 'eid', key: 'synthetic-a' }] },
  };
}
function corruption(input: ReturnType<typeof syncInput>) {
  const before = structuredClone(input);
  try {
    applyMasterChange(input);
  } catch (error) {
    expect(input).toEqual(before);
    expect(error).toBeInstanceOf(WorkbookLibraryError);
    if (!(error instanceof WorkbookLibraryError)) throw error;
    expect(error).toMatchObject({ name: 'WorkbookLibraryError', code: 'WORKBOOK_STORAGE_CORRUPT',
      message: ERROR_CATALOG.WORKBOOK_STORAGE_CORRUPT.text });
    return error;
  }
  throw new Error('Expected stored ownership corruption to throw');
}
it('throws structured corruption with the JSON parser cause for malformed stored ownership addresses without mutation', () => {
  const error = corruption(syncInput({ 'invalid-json-ownership': { owner: 'operator' } }));
  expect(error.cause).toBeInstanceOf(SyntaxError);
  expect(error.message).not.toContain('invalid-json-ownership');
});
it('throws structured corruption with the tuple validation cause for invalid stored ownership addresses without mutation', () => {
  const error = corruption(syncInput({ '["people","first",42]': { owner: 'operator' } }));
  expect(error.cause).toBeInstanceOf(z.ZodError);
  if (!(error.cause instanceof z.ZodError)) throw new Error('Expected ownership tuple validation cause');
  expect(error.cause.issues).toEqual([{ expected: 'string', code: 'invalid_type', path: [2],
    message: 'Invalid input: expected string, received number' }]);
});
it('syncs valid empty ownership and retains captured key witnesses without mutating inputs', () => {
  const input = syncInput(), before = structuredClone(input);
  const result = applyMasterChange(input);
  expect(result.receipt).toMatchObject({ state: 'applied', version: 2 });
  expect(result.ownership).toEqual({});
  expect(result.workbook.sheets[0].rows[1].cells[1].value).toBe('remote-note');
  expect(input.workbook).toEqual(before.workbook);
  expect(input.operation).toEqual(before.operation);
  expect(input.ownership).toEqual(before.ownership);
  expect(input.context).toEqual({ captured: true,
    witnesses: [{ sheetId: 'people', rowId: 'incoming-1', keyFieldId: 'eid', key: 'synthetic-a' }] });
});
it('preserves exact blank-header bindings only without a key or an owner', () => {
  const input = syncInput(), sheet = input.workbook.sheets[0];
  sheet.rows[0].cells = [{ value: '' }, { value: '' }];
  const keyed = structuredClone(input.workbook);
  sheet.columnBindings = sheet.columnBindings?.map(binding => ({ ...binding, sourceHeader: '', fieldId: null, basis: 'unmapped' }));
  const incoming = structuredClone(input.workbook);
  delete incoming.sheets[0].columnBindings;
  const operation = WorkbookOperationSchema.parse({ ...input.operation, change: { kind: 'sync', expectedVersion: 1, workbook: incoming } });
  const current = { ...input, operation, context: { captured: true, witnesses: [] }, preserveUnmappedPositions: true };
  const synced = applyMasterChange(current);
  expect(synced.receipt).toMatchObject({ state: 'applied', version: 2, changes: [] });
  expect(synced.workbook.sheets[0]).toEqual({ ...sheet, sourceHeaderRow: 1 });
  for (const proof of [
    { ownership: WorkbookOwnershipSchema.parse({ '["people","header","column:0"]': { owner: 'operator' } }) },
    { ownership: WorkbookOwnershipSchema.parse({ '["people","first","roster.notes"]': { owner: 'operator' } }) },
    { context: input.context },
    { workbook: keyed, type: { keyFieldId: 'eid', fields: ['eid', 'roster.notes'] }, context: { captured: false, witnesses: [] } },
  ]) {
    const attempt = { ...current, ...proof };
    const refused = applyMasterChange(attempt);
    expect(refused.receipt).toMatchObject({ state: 'resolve-required', reason: 'sync-ambiguous', version: 1, changes: [] });
    expect(refused.workbook).toEqual(attempt.workbook);
    expect(refused.ownership).toEqual(attempt.ownership);
  }
});
it.each(['missing', 'duplicate'])('retains resolve-required Sync semantics for a %s captured key', kind => {
  const input = syncInput({ '["people","first","roster.notes"]': { owner: 'operator' } });
  if (input.operation.change.kind !== 'sync') throw new Error('Expected synthetic Sync operation');
  input.operation.change.workbook.sheets[0].rows[kind === 'missing' ? 1 : 2].cells[0].value = kind === 'missing' ? 'other-key' : 'synthetic-a';
  const before = structuredClone(input);
  const result = applyMasterChange(input);
  expect(result.receipt).toMatchObject({ state: 'resolve-required', reason: 'sync-ambiguous', version: 1 });
  expect(result.workbook).toEqual(before.workbook);
  expect(result.ownership).toEqual(before.ownership);
  expect(input).toEqual(before);
});
it('keeps a genuine operator edit when an exact duplicate-header layout proves the chosen key column', () => {
  const owner = { owner: 'operator' } as const;
  const input = syncInput({ '["people","first","roster.notes"]': owner });
  if (input.operation.change.kind !== 'sync') throw new Error('Expected synthetic Sync operation');
  const old = input.workbook.sheets[0], incoming = input.operation.change.workbook.sheets[0];
  for (const sheet of [old, incoming]) {
    sheet.width++;
    sheet.rows.forEach((row, index) => row.cells.unshift({ value: index === 0 ? 'Key' : `unused-${index}` }));
  }
  old.columnBindings = [{ id: 'duplicate', sourceColumn: 0, sourceHeader: 'Key', fieldId: null, basis: 'unmapped' },
    ...(old.columnBindings ?? []).map((binding, index) => ({ ...binding, sourceColumn: index + 1 }))];
  incoming.rows[1].cells[0].value = 'unused-remote';
  const result = applyMasterChange({ ...input, preserveUnmappedPositions: true });
  expect(result.receipt).toMatchObject({ state: 'applied', version: 2 });
  expect(result.workbook.sheets[0].columnBindings).toEqual(old.columnBindings);
  expect(result.workbook.sheets[0].rows[1].cells.map(cell => cell.value)).toEqual(['unused-remote', 'synthetic-a', 'operator-note']);
  expect(result.ownership).toEqual({ '["people","incoming-1","roster.notes"]': owner });
  expect(input.context.witnesses).toEqual([{ sheetId: 'people', rowId: 'incoming-1', keyFieldId: 'eid', key: 'synthetic-a' }]);
});
function largeWorkbook(rows: number) {
  const workbook = syncInput().workbook;
  workbook.name = 'Large.xlsx';
  workbook.sheets[0].rows = [workbook.sheets[0].rows[0], ...Array.from({ length: rows }, (_, index) => ({ id: `row-${index}`, cells: [{ value: `synthetic-${index}` }, { value: `note-${index}` }] }))];
  return workbook;
}
it('saves a large workbook without searching the incoming rows for every cell', () => {
  const rows = 2000, workbook = largeWorkbook(rows), edited = structuredClone(workbook);
  edited.sheets[0].rows[rows].cells[1].value = 'operator-edit';
  const operation = WorkbookOperationSchema.parse({ operationId: 'synthetic-save', source: { kind: 'operator' },
    at: '2026-11-02T00:00:00.000Z', change: { kind: 'save', expectedVersion: 1, workbook: edited } });
  if (operation.change.kind !== 'save') throw new Error('Expected a save');
  let idReads = 0;
  for (const row of operation.change.workbook.sheets[0].rows) {
    const id = row.id;
    Object.defineProperty(row, 'id', { enumerable: true, get() { idReads++; return id; } });
  }
  const result = applyMasterChange({ workbook, version: 1, ownership: {}, type: undefined, operation, libraryId: 'synthetic-library', sequence: 1 });
  expect(result.receipt.state).toBe('applied');
  expect(result.ownership).toEqual({ [JSON.stringify(['people', `row-${rows - 1}`, 'roster.notes'])]: { owner: 'operator' } });
  expect(result.receipt.changes).toEqual([expect.objectContaining({ rowId: `row-${rows - 1}`, oldValue: `note-${rows - 1}`, newValue: 'operator-edit' })]);
  expect(idReads).toBeLessThanOrEqual(4 * (rows + 1));
});
it('refuses clearing an owned binding and retains previously cleared ownership during Sync and remap refusal', () => {
  const { workbook, libraryId } = syncInput();
  const edited = structuredClone(workbook);
  edited.sheets[0].rows[1].cells[1].value = 'operator-change';
  const relayOwner = JSON.stringify(['people', 'second', 'roster.notes']);
  const owner = JSON.stringify(['people', 'first', 'roster.notes']);
  const save = (before: typeof workbook, after: typeof workbook, version: number, ownership: WorkbookOwnership) => applyMasterChange({
    workbook: before, ownership, version, type: undefined, libraryId, sequence: version, preserveUnmappedPositions: true,
    operation: WorkbookOperationSchema.parse({ operationId: `save-${version}`, source: { kind: 'operator' },
      at: '2026-11-02T00:00:00.000Z', change: { kind: 'save', expectedVersion: version, workbook: after } }),
  });
  const realEdit = save(workbook, edited, 1, { [relayOwner]: { owner: 'relay', value: null } });
  expect(realEdit.ownership).toEqual({ [owner]: { owner: 'operator' }, [relayOwner]: { owner: 'relay', value: null } });
  expect(realEdit.receipt.changes).toEqual([expect.objectContaining({ rowId: 'first', fieldId: 'roster.notes', newValue: 'operator-change' })]);
  const unmapped = structuredClone(realEdit.workbook);
  const notes = unmapped.sheets[0].columnBindings?.[1];
  if (notes === undefined) throw new Error('Expected saved notes binding');
  notes.fieldId = null;
  notes.basis = 'unmapped';
  const result = save(realEdit.workbook, unmapped, 2, realEdit.ownership);
  expect(result.receipt).toMatchObject({ state: 'refused', reason: 'invalid', version: 2, changes: [] });
  expect(result.ownership).toEqual(realEdit.ownership);
  expect(result.workbook).toEqual(realEdit.workbook);
  const sync = syncInput(result.ownership);
  if (sync.operation.change.kind !== 'sync') throw new Error('Expected a Sync operation');
  sync.operation.change.expectedVersion = result.receipt.version;
  sync.operation.change.workbook.sheets[0].rows[2].cells[1].value = 'remote-second-note';
  const current = { ...sync, version: result.receipt.version, workbook: result.workbook, preserveUnmappedPositions: true };
  const withoutProof = structuredClone(current);
  const unproved = applyMasterChange(current);
  expect(unproved.receipt).toMatchObject({ state: 'resolve-required', reason: 'sync-ambiguous', version: 2, changes: [] });
  expect(unproved.workbook).toEqual(withoutProof.workbook);
  expect(unproved.ownership).toEqual(withoutProof.ownership);
  expect(current).toEqual(withoutProof);

  current.context.witnesses.push({ sheetId: 'people', rowId: 'second', keyFieldId: 'eid', key: 'synthetic-b' });
  const clearedContext = structuredClone(current.context);
  const refused = applyMasterChange({ ...current, workbook: unmapped, context: clearedContext });
  expect(refused.receipt).toMatchObject({ state: 'resolve-required', reason: 'sync-ambiguous', version: 2, changes: [] });
  expect(refused.workbook).toEqual(unmapped);
  expect(refused.ownership).toEqual(realEdit.ownership);
  expect(clearedContext).toEqual(current.context);

  const preserved = applyMasterChange(current);
  expect(preserved.receipt).toMatchObject({ state: 'applied', version: 3 });
  expect(preserved.workbook.sheets[0].rows[1].cells[1].value).toBe('operator-change');
  expect(preserved.workbook.sheets[0].rows[2].cells[1].value).toBeNull();
  expect(preserved.ownership).toEqual({
    '["people","incoming-1","roster.notes"]': { owner: 'operator' },
    '["people","incoming-2","roster.notes"]': { owner: 'relay', value: null },
  });
  expect(current.context.witnesses).toEqual([
    { sheetId: 'people', rowId: 'incoming-1', keyFieldId: 'eid', key: 'synthetic-a' },
    { sheetId: 'people', rowId: 'incoming-2', keyFieldId: 'eid', key: 'synthetic-b' },
  ]);
  const restored = save(unmapped, realEdit.workbook, 3, realEdit.ownership);
  expect(restored.receipt).toMatchObject({ state: 'refused', reason: 'invalid', version: 3, changes: [] });
  expect(restored.workbook).toEqual(unmapped);
  expect(restored.ownership).toEqual(realEdit.ownership);
});

it.each(['owner', 'witness'])('keeps a data row with only a %s in range across header changes', protection => {
  const input = syncInput(protection === 'owner' ? { '["people","first","roster.notes"]': { owner: 'operator' } } : {});
  if (protection === 'owner') input.context.witnesses = [];
  const workbook = structuredClone(input.workbook), sheet = workbook.sheets[0];
  const save = () => applyMasterChange({ ...input, preserveUnmappedPositions: true, operation: WorkbookOperationSchema.parse({
    ...input.operation, source: { kind: 'operator' }, change: { kind: 'save', expectedVersion: 1, workbook } }) });
  sheet.headerRow = 2;
  expect(save().receipt).toMatchObject({ state: 'refused', reason: 'invalid', version: 1, changes: [] });
  sheet.rows.unshift({ id: 'title', cells: [{ value: null }, { value: null }] });
  expect(save().receipt.state).toBe('applied');
});
it('refuses an exact-version clear of a captured key binding before its witness can be lost', () => {
  const input = syncInput(), workbook = structuredClone(input.workbook);
  const key = workbook.sheets[0].columnBindings?.[0];
  if (!key) throw new Error('Expected a key binding');
  key.fieldId = null;
  key.basis = 'unmapped';
  const operation = WorkbookOperationSchema.parse({ ...input.operation, source: { kind: 'operator' },
    change: { kind: 'save', expectedVersion: 1, workbook } });
  const before = structuredClone(input);
  const result = applyMasterChange({ ...input, operation, preserveUnmappedPositions: true });
  expect(result.receipt).toMatchObject({ state: 'refused', reason: 'invalid', version: 1, changes: [] });
  expect(result.workbook).toEqual(before.workbook);
  expect(input.context).toEqual(before.context);
});

it('applies an unowned mapped worksheet removal and refuses one that still has owners', () => {
  const input = syncInput(), archive = { ...structuredClone(input.workbook.sheets[0]), id: 'archive', name: 'Archive' };
  const workbook = { ...input.workbook, sheets: [archive, input.workbook.sheets[0]] };
  const ownership = WorkbookOwnershipSchema.parse({ '["archive","first","roster.notes"]': { owner: 'operator' } });
  const operation = WorkbookOperationSchema.parse({ ...input.operation, source: { kind: 'operator' },
    change: { kind: 'save', expectedVersion: 1, workbook: { ...workbook, sheets: workbook.sheets.slice(1) } } });
  const save = (next: WorkbookOwnership, witnesses: typeof input.context.witnesses = []) => applyMasterChange({
    ...input, workbook, ownership: next, operation, preserveUnmappedPositions: true, context: { captured: true, witnesses },
  });
  expect(save({}, [{ sheetId: 'people', rowId: 'first', keyFieldId: 'eid', key: 'synthetic-a' }])).toMatchObject({ receipt: { state: 'applied', version: 2 }, ownership: {}, workbook: { sheets: [workbook.sheets[1]] } });
  expect(save(ownership)).toMatchObject({ receipt: { state: 'refused', reason: 'invalid', version: 1 }, workbook, ownership });
  expect(save({}, [{ sheetId: 'archive', rowId: 'first', keyFieldId: 'eid', key: 'synthetic-a' }])).toMatchObject({ receipt: { state: 'refused', reason: 'invalid', version: 1 }, workbook });
});

it('keeps ownership created by a legacy mapping-only clear when current evidence cannot prove the original column', () => {
  const input = syncInput(), cleared = structuredClone(input.workbook);
  const notes = cleared.sheets[0].columnBindings?.[1];
  if (!notes) throw new Error('Expected a Notes binding');
  notes.fieldId = null;
  notes.basis = 'unmapped';
  const save = (workbook: typeof cleared, expectedVersion: number) => WorkbookOperationSchema.parse({
    ...input.operation, operationId: `legacy-mapping-${expectedVersion}`, source: { kind: 'operator' },
    change: { kind: 'save', expectedVersion, workbook },
  });
  const legacy = applyMasterChange({ ...input, operation: save(cleared, 1) });
  expect(legacy.receipt).toMatchObject({ state: 'applied', version: 2 });
  expect(legacy.workbook.sheets[0].rows).toEqual(input.workbook.sheets[0].rows);
  expect(legacy.ownership).toEqual({
    '["people","header","roster.notes"]': { owner: 'operator' },
    '["people","first","roster.notes"]': { owner: 'operator' },
    '["people","second","roster.notes"]': { owner: 'operator' },
  });
  const restored = applyMasterChange({ ...input, workbook: legacy.workbook, ownership: legacy.ownership, version: 2,
    operation: save(input.workbook, 2), preserveUnmappedPositions: true });
  expect(restored.receipt).toMatchObject({ state: 'refused', reason: 'invalid', version: 2, changes: [] });
  expect(restored.workbook).toEqual(cleared);
  expect(restored.ownership).toEqual(legacy.ownership);
});

it('protects an operator clear through setup, mapping and a workflow patch', () => {
  const input = syncInput(), { workbook, libraryId } = input;
  const sheet = workbook.sheets[0];
  delete sheet.columnBindings;
  sheet.rows[0].cells = [{ value: 'Employee ID' }, { value: 'Full Name' }];
  sheet.width++;
  sheet.rows.forEach((row, index) => row.cells.push({ value: index === 0 ? 'Notes' : null }));
  sheet.rows[1].cells[1].value = 'Original name';
  const edited = structuredClone(workbook);
  edited.sheets[0].rows[1].cells[1].value = null;
  const save = (before: typeof workbook, after: typeof workbook, version: number, ownership: WorkbookOwnership) => applyMasterChange({
    workbook: before, ownership, version, type: { keyFieldId: null, fields: [] }, libraryId, sequence: version, preserveUnmappedPositions: true,
    operation: WorkbookOperationSchema.parse({ ...input.operation, operationId: `synthetic-save-${version}`, source: { kind: 'operator' },
      change: { kind: 'save', expectedVersion: version, workbook: after } }),
  });
  const edit = save(workbook, edited, 1, {});
  const positionalOwner = { '["people","first","column:1"]': { owner: 'operator' } };
  expect(edit.receipt).toMatchObject({ state: 'applied', version: 2,
    changes: [expect.objectContaining({ rowId: 'first', fieldId: 'column:1', oldValue: 'Original name', newValue: null })] });
  expect(edit.ownership).toEqual(positionalOwner);

  const initialized = encodeEditableWorkbook(initializeMissingColumnBindings(decodeEditableWorkbook(edit.workbook), sheet.id));
  const setup = save(edit.workbook, initialized, 2, edit.ownership);
  expect(setup.receipt).toMatchObject({ state: 'applied', version: 3, changes: [] });
  expect(setup.workbook.sheets[0].columnBindings?.map(binding => binding.fieldId)).toEqual([null, null, null]);
  expect(setup.ownership).toEqual(positionalOwner);
  const mapped = structuredClone(setup.workbook);
  mapped.sheets[0].columnBindings = mapped.sheets[0].columnBindings?.map((binding, index) => ({
    ...binding, fieldId: ['eid', 'fullName', 'roster.notes'][index], basis: 'manual',
  }));
  const changedLayout = structuredClone(mapped), changedBinding = structuredClone(mapped);
  changedLayout.sheets[0].rows[2].cells[1].value = 'Unrelated edit';
  const nameBinding = changedBinding.sheets[0].columnBindings?.[1];
  if (!nameBinding) throw new Error('Expected a Full Name binding');
  nameBinding.sourceColumn = 0;
  const movedBinding = structuredClone(setup.workbook);
  const bindings = movedBinding.sheets[0].columnBindings;
  if (!bindings) throw new Error('Expected setup bindings');
  [bindings[0], bindings[1]] = [{ ...bindings[1], fieldId: 'fullName', basis: 'manual' }, bindings[0]];
  for (const unproved of [changedLayout, changedBinding, movedBinding]) {
    const refused = save(setup.workbook, unproved, 3, setup.ownership);
    expect(refused.receipt).toMatchObject({ state: 'refused', reason: 'invalid', version: 3, changes: [] });
    expect(refused.workbook).toEqual(setup.workbook);
    expect(refused.ownership).toEqual(positionalOwner);
  }
  const mapping = save(setup.workbook, mapped, 3, setup.ownership);
  expect(mapping.receipt).toMatchObject({ state: 'applied', version: 4, changes: [] });
  expect(mapping.workbook).toEqual(mapped);
  expect(mapping.ownership).toEqual({ '["people","first","fullName"]': { owner: 'operator' } });
  const context = { captured: false, witnesses: [] };
  const patch = WorkbookOperationSchema.parse({ ...input.operation, operationId: 'synthetic-patch',
    source: { kind: 'run-reference', runId: '10000000-0000-4000-8000-000000000001', referenceDigest: 'a'.repeat(64),
      authority: { sheetId: 'people', contentRevision: 4, keyFieldId: 'eid', requiredFields: ['eid', 'fullName', 'roster.notes'], writableFields: ['fullName', 'roster.notes'] } },
    change: { kind: 'patch', expectedVersion: 4, key: 'synthetic-a', values: { 'roster.notes': 'Workflow note', fullName: 'Workflow name' },
      selection: { sheetId: 'people', rowId: 'first', expectedVersion: 4 } } });
  for (const ownership of [mapping.ownership, setup.ownership]) {
    const refused = applyMasterChange({ ...input, workbook: mapping.workbook, ownership, version: 4, sequence: 4,
      context, operation: patch, preserveUnmappedPositions: true });
    expect(refused.receipt).toMatchObject({ state: 'resolve-required', reason: 'operator-edited', version: 4, changes: [] });
    expect(refused.workbook).toEqual(mapped);
    expect(refused.workbook.sheets[0].rows[1].cells[1].value).toBeNull();
    expect(refused.ownership).toEqual(ownership);
    expect(context).toEqual({ captured: false, witnesses: [] });
  }
  const incoming = structuredClone(workbook);
  incoming.sheets[0].rows.forEach((row, index) => { row.id = `incoming-${index}`; });
  incoming.sheets[0].rows[1].cells[1].value = 'Downloaded name';
  const current = { ...input, workbook: mapping.workbook, ownership: setup.ownership, version: 4, sequence: 4,
    context: { captured: false, witnesses: [] }, type: { keyFieldId: 'eid', fields: ['eid', 'fullName', 'roster.notes'] },
    operation: WorkbookOperationSchema.parse({ ...input.operation, change: { kind: 'sync', expectedVersion: 4, workbook: incoming } }),
  };
  const before = structuredClone(current);
  const refused = applyMasterChange({ ...current, preserveUnmappedPositions: true });
  expect(refused.receipt).toMatchObject({ state: 'resolve-required', reason: 'sync-ambiguous', version: 4, changes: [] });
  expect(refused.workbook).toEqual(mapped);
  expect(refused.ownership).toEqual(positionalOwner);
  expect(current).toEqual(before);

  const historical = applyMasterChange(current);
  expect(historical.receipt).toMatchObject({ state: 'applied', version: 5 });
  expect(historical.workbook.sheets[0].rows[1].cells[1].value).toBe('Downloaded name');
  expect(historical.ownership).toEqual({});
});

it('syncs operator-owned fields of a large keyed workbook with a bounded number of row scans', () => {
  const rows = 500, workbook = largeWorkbook(rows), incoming = structuredClone(workbook);
  delete incoming.sheets[0].columnBindings;
  incoming.sheets[0].rows.forEach((row, index) => { row.id = `incoming-${index}`; if (index > 0) row.cells[1].value = `remote-${index}`; });
  const ownership = WorkbookOwnershipSchema.parse(Object.fromEntries(Array.from({ length: rows }, (_, index) =>
    [JSON.stringify(['people', `row-${index}`, 'roster.notes']), { owner: 'operator' }])));
  const operation = WorkbookOperationSchema.parse({ operationId: 'synthetic-sync', source: { kind: 'sync', syncId: 'synthetic-sync' },
    at: '2026-11-02T00:00:00.000Z', change: { kind: 'sync', expectedVersion: 1, workbook: incoming } });
  const slice: (this: unknown[], start?: number, end?: number) => unknown[] = Array.prototype.slice;
  let rowScans = 0;
  const spy = vi.spyOn(Array.prototype, 'slice').mockImplementation(function (this: unknown[], ...args: [number?, number?]) {
    if (this.length === rows + 1) rowScans++;
    return slice.apply(this, args);
  });
  let result: ReturnType<typeof applyMasterChange>;
  try {
    result = applyMasterChange({ workbook, version: 1, ownership, type: { keyFieldId: 'eid', fields: ['eid', 'roster.notes'] },
      operation, libraryId: 'synthetic-library', sequence: 1 });
  } finally { spy.mockRestore(); }
  expect(result.receipt.state).toBe('applied');
  expect(result.workbook.sheets[0].rows.slice(1).map(row => row.cells[1].value)).toEqual(Array.from({ length: rows }, (_, index) => `note-${index}`));
  expect(Object.keys(result.ownership)).toHaveLength(rows);
  expect(rowScans).toBeLessThanOrEqual(8);
});

it('refuses a keyed sync when an owned key repeats in either workbook', () => {
  const ownership = WorkbookOwnershipSchema.parse({ [JSON.stringify(['people', 'row-0', 'roster.notes'])]: { owner: 'operator' } });
  const sync = (currentDuplicate: boolean) => {
    const workbook = largeWorkbook(3), incoming = structuredClone(workbook);
    delete incoming.sheets[0].columnBindings;
    (currentDuplicate ? workbook : incoming).sheets[0].rows[3].cells[0].value = 'synthetic-0';
    const operation = WorkbookOperationSchema.parse({ operationId: 'synthetic-sync', source: { kind: 'sync', syncId: 'synthetic-sync' },
      at: '2026-11-02T00:00:00.000Z', change: { kind: 'sync', expectedVersion: 1, workbook: incoming } });
    return applyMasterChange({ workbook, version: 1, ownership, type: { keyFieldId: 'eid', fields: ['eid', 'roster.notes'] },
      operation, libraryId: 'synthetic-library', sequence: 1 }).receipt;
  };
  expect(sync(false)).toMatchObject({ state: 'resolve-required', reason: 'sync-ambiguous' });
  expect(sync(true)).toMatchObject({ state: 'resolve-required', reason: 'sync-ambiguous' });
});
