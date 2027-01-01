import { z } from 'zod';
import type { WorkbookReplayContext } from '../../models/dashboard/workbook-library.js';
import { EditableWorkbookWireSchema, WorkbookOperationReceiptSchema, type EditableWorkbookWire, type WorkbookType, type WorkbookOperation, type WorkbookOperationReceipt } from '../../models/dashboard/workbooks.js';
import { addOwnedColumn, address, bindKeyedSheet, columns, decodeOwnerAddress, hasDuplicateHeader, same, syncByCapturedKeys, workbookKey } from './captured-key-sync.js';
export { workbookKey };
export const WorkbookOwnershipSchema = z.record(z.string(), z.discriminatedUnion('owner', [
  z.strictObject({ owner: z.literal('relay'), value: WorkbookOperationReceiptSchema.shape.changes.element.shape.newValue }), z.strictObject({ owner: z.literal('operator') }),
]));
export type WorkbookOwnership = z.infer<typeof WorkbookOwnershipSchema>;
type WorkbookRowKeyWitness = WorkbookReplayContext["witnesses"][number];
function workbookCells(workbook: EditableWorkbookWire, type: Pick<WorkbookType, 'keyFieldId' | 'fields'> | undefined, unchangedSheets?: ReadonlySet<string>) {
  const cells = new Map<string, { sheetId: string; rowId: string; fieldId: string; key?: string; value: EditableWorkbookWire['sheets'][number]['rows'][number]['cells'][number]['value'] }>();
  const counts = new Map<string, number>();
  if (type?.keyFieldId) countKeys(workbook, type.keyFieldId, counts);
  for (const sheet of workbook.sheets) {
    if (unchangedSheets?.has(sheet.id)) continue;
    const keyColumn = type?.keyFieldId ? columns(sheet, type.keyFieldId)[0] : undefined;
    sheet.rows.forEach((row, rowIndex) => row.cells.forEach((cell, column) => {
      const fieldId = sheet.columnBindings?.[column]?.fieldId ?? `column:${column}`;
      const value = keyColumn === undefined ? undefined : workbookKey(row.cells[keyColumn]?.value);
      const key = rowIndex >= (sheet.headerRow ?? 1) && value !== undefined && counts.get(value) === 1 ? value : undefined;
      const identity = key === undefined ? JSON.stringify(['row', sheet.id, row.id, fieldId]) : JSON.stringify(['key', key, fieldId]);
      cells.set(identity, { sheetId: sheet.id, rowId: row.id, fieldId, ...(key === undefined ? {} : { key }), value: cell.value });
    }));
  }
  return cells;
}
function countKeys(workbook: EditableWorkbookWire, keyFieldId: string, counts: Map<string, number>) {
  for (const sheet of workbook.sheets) {
    const keyColumns = columns(sheet, keyFieldId);
    for (const row of sheet.rows.slice(sheet.headerRow ?? 1)) {
      for (const key of new Set(keyColumns.map(column => workbookKey(row.cells[column]?.value)).filter((value): value is string => value !== undefined)))
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
}
function journalChanges(before: EditableWorkbookWire, after: EditableWorkbookWire, type: Pick<WorkbookType, 'keyFieldId' | 'fields'> | undefined, unchangedSheets?: ReadonlySet<string>) {
  const oldCells = workbookCells(before, type, unchangedSheets), newCells = workbookCells(after, type, unchangedSheets);
  return [...new Set([...oldCells.keys(), ...newCells.keys()])].flatMap(id => {
    const previous = oldCells.get(id), next = newCells.get(id);
    if (same(previous?.value ?? null, next?.value ?? null)) return [];
    const location = next ?? previous!;
    return [{ sheetId: location.sheetId, rowId: location.rowId, fieldId: location.fieldId,
      ...(location.key === undefined ? {} : { key: location.key }), oldValue: previous?.value ?? null, newValue: next?.value ?? null }];
  });
}
export function workbookMatches(workbook: EditableWorkbookWire, keyField: string, key: string) {
  return workbook.sheets.flatMap(sheet => {
    const indexes = columns(sheet, keyField);
    return sheet.rows.slice(sheet.headerRow ?? 1).flatMap(row => indexes.some(index => workbookKey(row.cells[index]?.value) === key)
      ? [{ sheetId: sheet.id, rowId: row.id, sheet, row }] : []);
  });
}
function workbookMatchIndex(workbook: EditableWorkbookWire, keyField: string) {
  const index = new Map<string, ReturnType<typeof workbookMatches>>();
  for (const sheet of workbook.sheets) {
    const indexes = columns(sheet, keyField);
    for (const row of sheet.rows.slice(sheet.headerRow ?? 1)) {
      const keys = indexes.map(column => workbookKey(row.cells[column]?.value));
      for (const key of new Set(keys.filter(value => value !== undefined))) {
        const matches = index.get(key) ?? [];
        matches.push({ sheetId: sheet.id, rowId: row.id, sheet, row });
        index.set(key, matches);
      }
    }
  }
  return (key: string) => index.get(key) ?? [];
}
function workbookLookup(workbook: EditableWorkbookWire) {
  type Sheet = EditableWorkbookWire['sheets'][number];
  const sheets = new Map<string, Sheet>(), rows = new Map<Sheet, Map<string, Sheet['rows'][number]>>(), fields = new Map<Sheet, Map<string, number[]>>();
  for (const sheet of workbook.sheets) if (!sheets.has(sheet.id)) sheets.set(sheet.id, sheet);
  return {
    sheet: (id: string) => sheets.get(id),
    row(sheet: Sheet, id: string) {
      let byId = rows.get(sheet);
      if (byId === undefined) {
        byId = new Map();
        for (const row of sheet.rows) if (!byId.has(row.id)) byId.set(row.id, row);
        rows.set(sheet, byId);
      }
      return byId.get(id);
    },
    columns(sheet: Sheet, field: string) {
      let byField = fields.get(sheet);
      if (byField === undefined) { byField = new Map(); fields.set(sheet, byField); }
      let indexes = byField.get(field);
      if (indexes === undefined) { indexes = columns(sheet, field); byField.set(field, indexes); }
      return indexes;
    },
  };
}
function bindingPositions(sheet: Sheet | undefined) {
  const positions = new Map<string, { index: number; id: string; sourceColumn: number | null; sourceHeader: string }[]>();
  sheet?.columnBindings?.forEach(({ fieldId, id, sourceColumn, sourceHeader }, index) => {
    if (fieldId === null) return;
    const existing = positions.get(fieldId) ?? [];
    existing.push({ index, id, sourceColumn, sourceHeader });
    positions.set(fieldId, existing);
  });
  return positions;
}
function ownsColumn(sheet: Sheet, field: string, ownership: WorkbookOwnership) {
  return sheet.rows.some(row => ownership[address(sheet.id, row.id, field)] !== undefined);
}
function transferPositionOwnership(sheet: Sheet, next: Sheet, { index: position, field }: { index: number; field: string }, ownership: WorkbookOwnership) {
  const previous = sheet.columnBindings?.[position], binding = next.columnBindings?.[position];
  if (previous?.fieldId !== null || !binding || previous.id !== binding.id || previous.sourceColumn !== binding.sourceColumn
    || previous.sourceHeader !== binding.sourceHeader || (sheet.headerRow ?? 1) !== (next.headerRow ?? 1)
    || sheet.sourceHeaderRow !== next.sourceHeaderRow) return false;
  for (const row of sheet.rows) {
    const key = address(sheet.id, row.id, `column:${position}`), owner = ownership[key];
    if (owner === undefined) continue;
    ownership[address(sheet.id, row.id, field)] = owner;
    delete ownership[key];
  }
  return true;
}
function hidesProtectedRow(sheet: Sheet, next: Sheet, owners: ReturnType<typeof decodeOwnerAddress>[], witnesses: WorkbookReplayContext['witnesses']) {
  const excluded = new Set(sheet.rows.slice(sheet.headerRow ?? 1).map(row => row.id));
  for (const row of next.rows.slice(next.headerRow ?? 1)) excluded.delete(row.id);
  return excluded.size > 0 && (witnesses.some(item => item.sheetId === sheet.id && excluded.has(item.rowId))
    || owners.some(([sheetId, rowId]) => sheetId === sheet.id && excluded.has(rowId)));
}
function changesProtectedBinding(before: EditableWorkbookWire, next: ReturnType<typeof replaceWorkbookContent>, ownership: WorkbookOwnership,
  witnesses: WorkbookReplayContext['witnesses']) {
  const addresses = Object.keys(ownership);
  if (addresses.length === 0 && witnesses.length === 0) return false;
  const incoming = workbookLookup(next.workbook);
  const headerMoves = before.sheets.flatMap(sheet => {
    const edited = incoming.sheet(sheet.id);
    return edited && (sheet.headerRow ?? 1) !== (edited.headerRow ?? 1) ? [{ sheet, edited }] : [];
  });
  const owners = headerMoves.length ? addresses.map(decodeOwnerAddress) : [];
  if (headerMoves.some(({ sheet, edited }) => hidesProtectedRow(sheet, edited, owners, witnesses))) return true;
  const keys = new Map<string, Set<string>>();
  for (const { sheetId, keyFieldId } of witnesses) {
    const fields = keys.get(sheetId) ?? new Set<string>();
    fields.add(keyFieldId);
    keys.set(sheetId, fields);
  }
  return before.sheets.some(sheet => {
    const nextSheet = incoming.sheet(sheet.id), old = bindingPositions(sheet), updated = bindingPositions(nextSheet);
    const indexes = new Map(sheet.columnBindings?.map((binding, index) => [binding.id, index]));
    return [...new Set([...old.keys(), ...updated.keys()])].some(field => {
      const previous = old.get(field), current = updated.get(field);
      if (previous?.length === 1 && same(previous, current)) return false;
      if (keys.get(sheet.id)?.has(field) || ownsColumn(sheet, field, ownership)) return true;
      if (![...(previous ?? []), ...(current ?? [])].some(({ index, id }) => {
        const origin = indexes.get(id) ?? index;
        return ownsColumn(sheet, `column:${index}`, ownership) || (origin !== index && ownsColumn(sheet, `column:${origin}`, ownership));
      })) return false;
      return previous !== undefined || current?.length !== 1 || !nextSheet || !next.unchangedSheets.has(sheet.id)
        || !transferPositionOwnership(sheet, nextSheet, { index: current[0].index, field }, ownership);
    });
  });
}
export function replaceWorkbookContent(before: EditableWorkbookWire, next: EditableWorkbookWire, ownership: WorkbookOwnership,
  { priorWitnesses, preserveUnmappedPositions = false }: { priorWitnesses: WorkbookReplayContext['witnesses']; preserveUnmappedPositions?: boolean }) {
  const incoming = workbookLookup(next);
  const unchangedSheets = new Set<string>();
  for (const sheet of before.sheets) {
    const nextSheet = incoming.sheet(sheet.id);
    if (preserveUnmappedPositions && nextSheet?.width === sheet.width && same(sheet.rows, nextSheet.rows)) {
      unchangedSheets.add(sheet.id);
      continue;
    }
    for (const row of sheet.rows) {
      const nextRow = nextSheet === undefined ? undefined : incoming.row(nextSheet, row.id);
      row.cells.forEach((cell, col) => {
        const field = sheet.columnBindings?.[col]?.fieldId ?? `column:${col}`;
        const nextCol = nextSheet?.columnBindings ? incoming.columns(nextSheet, field)[0] : col;
        const after = nextCol === undefined ? undefined : nextRow?.cells[nextCol];
        if ((!preserveUnmappedPositions || nextSheet !== undefined) && !same(cell, after ?? null)) {
          ownership[address(sheet.id, row.id, field)] = { owner: 'operator' };
        }
      });
    }
  }
  const witnesses = priorWitnesses.filter(witness => {
    const sheet = incoming.sheet(witness.sheetId);
    const row = sheet === undefined ? undefined : incoming.row(sheet, witness.rowId);
    const keyColumns = sheet === undefined ? [] : incoming.columns(sheet, witness.keyFieldId);
    return row !== undefined && keyColumns.length === 1 && workbookKey(row.cells[keyColumns[0]]?.value) === witness.key;
  });
  return { workbook: structuredClone(next), witnesses, unchangedSheets };
}
type Sheet = EditableWorkbookWire['sheets'][number];
type Row = Sheet['rows'][number];
type Match = ReturnType<typeof workbookMatches>[number];
type KeyedType = { keyFieldId: string; fields: readonly string[] };
type RowChange = Extract<WorkbookOperation['change'], { kind: 'patch' | 'add' }>;
type Edit = { workbook: EditableWorkbookWire; ownership: WorkbookOwnership; receipt: WorkbookOperationReceipt; preserveUnmappedPositions: boolean };
type Refusal = { reason: NonNullable<WorkbookOperationReceipt['reason']>; resolve?: boolean };
function bindLegacyIncoming(workbook: EditableWorkbookWire, incoming: Sheet, keyFieldId: string) {
  if (incoming.columnBindings) return true;
  const sources = workbook.sheets.filter(sheet => sheet.name === incoming.name);
  if (sources.length !== 1) return false;
  const source = sources[0], keyColumns = columns(source, keyFieldId);
  if (!source.columnBindings || keyColumns.length !== 1) return false;
  const keyHeader = source.columnBindings[keyColumns[0]].sourceHeader;
  const headers = incoming.rows.flatMap((row, index) => row.cells.filter(cell => cell.value === keyHeader).length === 1 ? [index] : []);
  if (headers.length !== 1) return false;
  incoming.headerRow = headers[0] + 1;
  incoming.sourceHeaderRow = incoming.headerRow;
  const used = new Set<string>();
  incoming.columnBindings = incoming.rows[headers[0]].cells.map((cell, index) => {
    const bindings = source.columnBindings?.filter(binding => binding.sourceHeader === cell.value) ?? [];
    const binding = bindings.length === 1 ? bindings[0] : undefined;
    if (binding?.fieldId && !used.has(binding.fieldId)) {
      used.add(binding.fieldId);
      return { ...binding, sourceColumn: index };
    }
    return { id: `${incoming.id}:column:${index}`, sourceColumn: index, sourceHeader: typeof cell.value === 'string' ? cell.value : '', fieldId: null, basis: 'unmapped' as const };
  });
  if (columns(incoming, keyFieldId).length !== 1) return false;
  return true;
}
function copyField(source: { sheet: Sheet; row: Row; verifyLayout: boolean }, target: Match, field: string, owner: WorkbookOwnership[string]) {
  const { sheet, row, verifyLayout } = source;
  let targetColumns = columns(target.sheet, field);
  const sourceColumns = columns(sheet, field);
  if (sourceColumns.length !== 1 || targetColumns.length > 1) return false;
  if (!targetColumns.length) {
    const index = addOwnedColumn(sheet, sourceColumns[0], target.sheet, verifyLayout ? 'current' : 'typed-replay');
    if (index === undefined) return false;
    targetColumns = [index];
  }
  if (verifyLayout && (hasDuplicateHeader(sheet, sourceColumns[0]) || hasDuplicateHeader(target.sheet, targetColumns[0]))) return false;
  const cell = target.row.cells[targetColumns[0]], original = row.cells[sourceColumns[0]];
  if (owner.owner === 'relay' && !same(original.value, owner.value)) return false;
  Object.assign(cell, structuredClone(original));
  for (const name of ['richText', 'hyperlink', 'tooltip'] as const) if (original[name] === undefined) delete cell[name];
  return true;
}
function syncByType(workbook: EditableWorkbookWire, incomingWorkbook: EditableWorkbookWire, type: KeyedType,
  state: { ownership: WorkbookOwnership; witnesses: WorkbookReplayContext['witnesses']; verifyLayout: boolean }) {
  const { ownership } = state;
  const unrelocated = state.verifyLayout ? new Set(Object.keys(ownership)) : undefined;
  const next = structuredClone(incomingWorkbook), nextOwnership: WorkbookOwnership = {};
  const legacyTargets = new Map<string, Match>();
  for (const incoming of next.sheets) {
    const bound = state.verifyLayout ? bindKeyedSheet(workbook, incoming, type.keyFieldId) : bindLegacyIncoming(workbook, incoming, type.keyFieldId);
    if (!bound) return undefined;
  }
  const currentMatches = workbookMatchIndex(workbook, type.keyFieldId), incomingMatches = workbookMatchIndex(next, type.keyFieldId);
  for (const sheet of workbook.sheets) for (const row of sheet.rows.slice(sheet.headerRow ?? 1)) {
    const keyCol = columns(sheet, type.keyFieldId);
    if (keyCol.length !== 1) return undefined;
    const key = workbookKey(row.cells[keyCol[0]].value);
    const copied = type.fields.every(field => {
      const sourceAddress = address(sheet.id, row.id, field);
      const owner = ownership[sourceAddress];
      if (!owner) return true;
      if (key === undefined || currentMatches(key).length !== 1) return false;
      const matches = incomingMatches(key);
      if (matches.length !== 1) return false;
      const target = matches[0];
      legacyTargets.set(JSON.stringify([sheet.id, row.id]), target);
      if (!copyField({ sheet, row, verifyLayout: state.verifyLayout }, target, field, owner)) return false;
      nextOwnership[address(target.sheetId, target.rowId, field)] = owner;
      unrelocated?.delete(sourceAddress);
      return true;
    });
    if (!copied) return undefined;
  }
  if (unrelocated?.size) return undefined;
  const witnesses = state.witnesses.flatMap(witness => {
    const target = legacyTargets.get(JSON.stringify([witness.sheetId, witness.rowId]));
    if (target === undefined) return [];
    const keyColumns = columns(target.sheet, witness.keyFieldId);
    return keyColumns.length === 1 && workbookKey(target.row.cells[keyColumns[0]]?.value) === witness.key
      ? [{ ...witness, sheetId: target.sheetId, rowId: target.rowId }] : [];
  });
  return { workbook: next, ownership: nextOwnership, witnesses };
}
function addRow(edit: Edit, change: Extract<RowChange, { kind: 'add' }>, type: KeyedType): Match | Refusal {
  const { workbook, ownership, receipt } = edit;
  const sheet = workbook.sheets.find(item => item.id === change.sheetId);
  if (!sheet || sheet.rows.some(row => row.id === change.rowId) || columns(sheet, type.keyFieldId).length !== 1) return { reason: 'invalid' };
  const keyValue = type.keyFieldId in change.values ? change.values[type.keyFieldId] : change.key;
  if (workbookKey(keyValue) !== change.key) return { reason: 'invalid' };
  const row: EditableWorkbookWire['sheets'][number]['rows'][number] = { id: change.rowId, cells: Array.from({ length: sheet.width }, () => ({ value: null })) };
  row.cells[columns(sheet, type.keyFieldId)[0]].value = keyValue;
  ownership[address(sheet.id, row.id, type.keyFieldId)] = { owner: 'relay', value: keyValue };
  receipt.changes.push({ sheetId: sheet.id, rowId: row.id, fieldId: type.keyFieldId, key: change.key, oldValue: null, newValue: keyValue });
  sheet.rows.push(row);
  return { sheetId: sheet.id, rowId: row.id, sheet, row };
}
function selectRow(edit: Edit, change: RowChange, type: KeyedType): Match | Refusal {
  const { workbook, receipt } = edit;
  if (!Object.keys(change.values).length || Object.keys(change.values).some(field => !type.fields.includes(field))) return { reason: 'invalid' };
  let matches = workbookMatches(workbook, type.keyFieldId, change.key);
  receipt.candidates = matches.map(({ sheetId, rowId }) => ({ sheetId, rowId }));
  if (change.kind === 'add') {
    if (matches.length) return { reason: 'duplicate-key', resolve: true };
    return addRow(edit, change, type);
  }
  if (change.selection) {
    if (change.selection.expectedVersion !== receipt.version) return { reason: 'stale-selection', resolve: true };
    matches = matches.filter(match => match.sheetId === change.selection?.sheetId && match.rowId === change.selection.rowId);
  }
  if (!matches.length) return { reason: 'missing-key', resolve: true };
  if (matches.length !== 1) return { reason: 'duplicate-key', resolve: true };
  return matches[0];
}
function operatorEdited(owner: WorkbookOwnership[string] | undefined, value: unknown) {
  if (owner?.owner === 'operator') return true;
  return owner?.owner === 'relay' ? !same(value, owner.value) : value !== null && value !== '';
}
function editRow(edit: Edit, change: RowChange, type: KeyedType): WorkbookRowKeyWitness | Refusal {
  const { ownership, receipt } = edit;
  const match = selectRow(edit, change, type);
  if ('reason' in match) return match;
  for (const [field, value] of Object.entries(change.values)) {
    if (field === type.keyFieldId && workbookKey(value) !== change.key) return { reason: 'invalid' };
    if (change.kind === 'add' && field === type.keyFieldId) continue;
    const indexes = columns(match.sheet, field);
    if (indexes.length !== 1) return { reason: 'invalid' };
    const cell = match.row.cells[indexes[0]], id = address(match.sheetId, match.rowId, field), owner = ownership[id];
    if (operatorEdited(owner, cell.value) || (edit.preserveUnmappedPositions && ownership[address(match.sheetId, match.rowId, `column:${indexes[0]}`)] !== undefined))
      return { reason: 'operator-edited', resolve: true };
    receipt.changes.push({ sheetId: match.sheetId, rowId: match.rowId, fieldId: field, key: change.key, oldValue: cell.value, newValue: value });
    cell.value = structuredClone(value); delete cell.richText; delete cell.hyperlink; delete cell.tooltip;
    ownership[id] = { owner: 'relay', value: structuredClone(value) };
  }
  return { sheetId: match.sheetId, rowId: match.rowId, keyFieldId: type.keyFieldId, key: change.key };
}
function unsupported(workbook: EditableWorkbookWire, change: WorkbookOperation['change']) {
  return change.kind !== 'metadata' && change.kind !== 'version' && (workbook.hasFormulas || workbook.unsupportedMetadata || ('workbook' in change && (change.workbook.hasFormulas || change.workbook.unsupportedMetadata)));
}
function applyRow(edit: Edit, change: RowChange, type: Pick<WorkbookType, 'keyFieldId' | 'fields'> | undefined,
  replay: WorkbookReplayContext): Refusal | undefined {
  if (!type || type.keyFieldId === null) return { reason: 'invalid' };
  const witness = editRow(edit, change, { ...type, keyFieldId: type.keyFieldId });
  if ('reason' in witness) return witness;
  if (!replay.witnesses.some(item => same(item, witness))) replay.witnesses = [...replay.witnesses, witness];
  if (edit.receipt.source.kind === 'run-reference') replay.captured = true;
  return undefined;
}

function applyContent(edit: Edit, change: Exclude<WorkbookOperation['change'], { kind: 'metadata' | 'version' }>,
  type: Pick<WorkbookType, 'keyFieldId' | 'fields'> | undefined, replay: WorkbookReplayContext): Refusal | undefined {
  const { workbook, ownership, receipt, preserveUnmappedPositions } = edit;
  if (change.kind === 'save' || change.kind === 'sync') {
    if (change.workbook.libraryId !== receipt.libraryId) return { reason: 'invalid' };
    if (change.kind === 'save') {
      const saved = replaceWorkbookContent(workbook, change.workbook, ownership, { priorWitnesses: replay.witnesses, preserveUnmappedPositions });
      if (preserveUnmappedPositions && changesProtectedBinding(workbook, saved, ownership, replay.witnesses)) return { reason: 'invalid' };
      edit.workbook = saved.workbook;
      replay.witnesses = saved.witnesses;
      receipt.changes = journalChanges(workbook, edit.workbook, type, saved.unchangedSheets);
    } else {
      if (!replay.captured && !type) return { reason: 'invalid' };
      const mapped = replay.captured || !type || type.keyFieldId === null
        ? syncByCapturedKeys(workbook, change.workbook, { ownership, witnesses: replay.witnesses, verifyLayout: preserveUnmappedPositions })
        : syncByType(workbook, change.workbook, { ...type, keyFieldId: type.keyFieldId },
          { ownership, witnesses: replay.witnesses, verifyLayout: preserveUnmappedPositions });
      if (!mapped) return { reason: 'sync-ambiguous', resolve: true };
      edit.workbook = mapped.workbook;
      edit.ownership = mapped.ownership;
      replay.witnesses = mapped.witnesses;
      receipt.changes = journalChanges(workbook, edit.workbook, type);
    }
    return undefined;
  }
  return applyRow(edit, change, type, replay);
}

function replayContext(context: WorkbookReplayContext | undefined): WorkbookReplayContext {
  return { witnesses: context?.witnesses ?? [], captured: context?.captured ?? false };
}

export function applyMasterChange(input: Readonly<{ workbook: EditableWorkbookWire; version: number; ownership: WorkbookOwnership;
  type: Pick<WorkbookType, 'keyFieldId' | 'fields'> | undefined; operation: WorkbookOperation; libraryId: string; sequence: number;
  context?: WorkbookReplayContext; preserveUnmappedPositions?: boolean }>): Readonly<{
    workbook: EditableWorkbookWire; ownership: WorkbookOwnership; receipt: WorkbookOperationReceipt;
  }> {
  const workbook = structuredClone(input.workbook), ownership = structuredClone(input.ownership);
  const replay = replayContext(input.context);
  const { operation } = input, change = operation.change;
  const type = operation.source.kind === 'run-reference'
    ? { keyFieldId: operation.source.authority.keyFieldId, fields: operation.source.authority.writableFields } : input.type;
  const receipt: WorkbookOperationReceipt = { operationId: operation.operationId, sequence: input.sequence, libraryId: input.libraryId,
    state: 'applied', version: input.version, ...('key' in change ? { key: change.key } : {}), candidates: [], changes: [], source: operation.source, at: operation.at };
  const refuse = (reason: NonNullable<WorkbookOperationReceipt['reason']>, resolve = false) => ({ workbook: input.workbook, ownership: input.ownership,
    receipt: WorkbookOperationReceiptSchema.parse({ ...receipt, state: resolve ? 'resolve-required' : 'refused', reason, changes: [] }) });
  if (operation.source.kind === 'run-reference' && change.kind !== 'patch') return refuse('invalid');
  if ('expectedVersion' in change && change.expectedVersion !== undefined && change.expectedVersion !== input.version) return refuse('version-conflict', change.kind === 'patch');
  if (unsupported(workbook, change)) return refuse('metadata-unsupported');
  if (change.kind === 'version' || change.kind === 'metadata') return { workbook, ownership, receipt };
  const edit = { workbook, ownership, receipt, preserveUnmappedPositions: input.preserveUnmappedPositions ?? false };
  const failure = applyContent(edit, change, type, replay);
  if (failure) return refuse(failure.reason, failure.resolve);
  const parsed = EditableWorkbookWireSchema.safeParse(edit.workbook);
  if (!parsed.success) return refuse('invalid');
  if (input.context) { input.context.witnesses = replay.witnesses; input.context.captured = replay.captured; }
  receipt.version++;
  return { workbook: parsed.data, ownership: edit.ownership, receipt: WorkbookOperationReceiptSchema.parse(receipt) };
}
