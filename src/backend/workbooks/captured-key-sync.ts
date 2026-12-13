import { z } from 'zod';
import type { WorkbookReplayContext } from '../../models/dashboard/workbook-library.js';
import { WorkbookLibraryError } from './workbook-library-error.js';
import type { EditableWorkbookWire } from '../../models/dashboard/workbooks.js';
import type { WorkbookOwnership } from './master-changes.js';
import { canonicalJsonStringify } from '../../rules/validation/canonical-json.js';
type WorkbookRowKeyWitness = WorkbookReplayContext["witnesses"][number];
export const same = (a: unknown, b: unknown) => canonicalJsonStringify(JSON.parse(JSON.stringify(a ?? null))) === canonicalJsonStringify(JSON.parse(JSON.stringify(b ?? null)));
export const address = (sheet: string, row: string, field: string) => JSON.stringify([sheet, row, field]);
export function columns(sheet: EditableWorkbookWire['sheets'][number], field: string): number[] {
  return sheet.columnBindings?.flatMap((binding, index) => binding.fieldId === field ? [index] : []) ?? [];
}
export function workbookKey(value: unknown): string | undefined {
  if (typeof value === 'string') return value.length ? value : undefined;
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined;
}

type Sheet = EditableWorkbookWire['sheets'][number];
type Row = Sheet['rows'][number];
type SheetMap = Map<string, { old: Sheet; current: Sheet }>;

function capturedOwners(workbook: EditableWorkbookWire, ownership: WorkbookOwnership) {
  const addressSchema = z.tuple([z.string(), z.string(), z.string()]);
  const indexes = new Map<string, Map<string, number>>();
  for (const sheet of workbook.sheets) indexes.set(sheet.id, new Map<string, number>(sheet.rows.map((row, index) => [row.id, index])));
  const owners = Object.entries(ownership).flatMap(([id, owner]) => {
    let decoded: unknown;
    try { decoded = JSON.parse(id); } catch (cause) { throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT', { cause }); }
    const parsed = addressSchema.safeParse(decoded);
    if (!parsed.success) throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT', { cause: parsed.error });
    const [sheetId, rowId, fieldId] = parsed.data;
    const sheet = workbook.sheets.find(sheet => sheet.id === sheetId);
    const rowIndex = indexes.get(sheetId)?.get(rowId) ?? -1;
    return sheet !== undefined && rowIndex >= (sheet.headerRow ?? 1) ? [{ sheetId, rowId, fieldId, owner }] : [];
  });
  return { owners, indexes };
}

function bindSheet(old: Sheet, current: Sheet, owners: ReturnType<typeof capturedOwners>['owners'], witnesses: readonly WorkbookRowKeyWitness[]) {
  const mapped = old.columnBindings?.filter(binding => binding.fieldId !== null) ?? [];
  if (!old.columnBindings || mapped.length === 0) {
    if (owners.some(owner => owner.sheetId === old.id) || witnesses.some(witness => witness.sheetId === old.id)) return false;
    return 'skip';
  }
  const ownedFields = new Set(owners.filter(owner => owner.sheetId === old.id).map(owner => owner.fieldId));
  const keyFields = new Set(witnesses.filter(witness => witness.sheetId === old.id).map(witness => witness.keyFieldId));
  const anchors = mapped.filter(binding => binding.fieldId !== null && (!ownedFields.has(binding.fieldId) || keyFields.has(binding.fieldId)));
  if (anchors.length === 0 || new Set(mapped.map(binding => binding.sourceHeader)).size !== mapped.length) return false;
  const headers = current.rows.flatMap((row, index) => anchors.every(binding => row.cells.filter(cell => cell.value === binding.sourceHeader).length === 1) ? [index] : []);
  if (headers.length !== 1) return false;
  current.headerRow = headers[0] + 1;
  current.sourceHeaderRow = current.headerRow;
  const header = current.rows[headers[0]];
  current.columnBindings = header.cells.map((cell, index) => {
    const matches = old.columnBindings?.filter(binding => binding.sourceHeader === cell.value) ?? [];
    const binding = matches.length === 1 ? matches[0] : undefined;
    return binding === undefined ? { id: `${current.id}:column:${index}`, sourceColumn: index,
      sourceHeader: typeof cell.value === 'string' ? cell.value : '', fieldId: null, basis: 'unmapped' as const }
      : { ...binding, sourceColumn: index };
  });
  return true;
}

function mapSheets(workbook: EditableWorkbookWire, next: EditableWorkbookWire, owners: ReturnType<typeof capturedOwners>['owners'], witnesses: readonly WorkbookRowKeyWitness[]) {
  const sheets: SheetMap = new Map();
  for (const current of next.sheets) {
    const sources = workbook.sheets.filter(sheet => sheet.name === current.name);
    if (sources.length === 0) {
      if (current.columnBindings !== undefined) return undefined;
      continue;
    }
    if (sources.length !== 1 || current.columnBindings !== undefined) return undefined;
    const old = sources[0];
    if (sheets.has(old.id)) return undefined;
    const bound = bindSheet(old, current, owners, witnesses);
    if (!bound) return undefined;
    if (bound === 'skip') continue;
    sheets.set(old.id, { old, current });
  }
  return sheets;
}

function rowIndex() {
  const rowsById = new WeakMap<Sheet, Map<string, Row>>();
  const columnsBySheet = new WeakMap<Sheet, Map<string, number[]>>();
  const indexedColumns = (sheet: Sheet, field: string) => {
    let fields = columnsBySheet.get(sheet);
    if (fields === undefined) { fields = new Map(); columnsBySheet.set(sheet, fields); }
    let indexes = fields.get(field);
    if (indexes === undefined) { indexes = columns(sheet, field); fields.set(field, indexes); }
    return indexes;
  };
  const rowFor = (sheet: Sheet, id: string) => {
    let rows = rowsById.get(sheet);
    if (rows === undefined) { rows = new Map<string, Row>(sheet.rows.map(row => [row.id, row])); rowsById.set(sheet, rows); }
    return rows.get(id);
  };
  const keysBySheet = new WeakMap<Sheet, Map<string, Map<string, Row[]>>>();
  const keyedRows = (sheet: Sheet, field: string, key: string) => {
    let fields = keysBySheet.get(sheet);
    if (fields === undefined) { fields = new Map(); keysBySheet.set(sheet, fields); }
    let keys = fields.get(field);
    if (keys === undefined) {
      const indexes = indexedColumns(sheet, field);
      if (indexes.length !== 1) return undefined;
      keys = new Map();
      for (const row of sheet.rows.slice(sheet.headerRow ?? 1)) {
        const value = workbookKey(row.cells[indexes[0]]?.value);
        if (value === undefined) continue;
        const group = keys.get(value) ?? [];
        group.push(row); keys.set(value, group);
      }
      fields.set(field, keys);
    }
    return keys.get(key) ?? [];
  };
  return { indexedColumns, columnsBySheet, keyedRows, rowFor };
}

function resolveProofs(mapped: { old: Sheet; current: Sheet }, oldRow: Row, proofs: WorkbookRowKeyWitness[], keyedRows: ReturnType<typeof rowIndex>['keyedRows']) {
  if (!proofs.length) return undefined;
  let target: { sheet: typeof mapped.current; row: typeof mapped.current.rows[number] } | undefined;
  for (const witness of proofs) {
    const oldMatches = keyedRows(mapped.old, witness.keyFieldId, witness.key);
    const matches = keyedRows(mapped.current, witness.keyFieldId, witness.key);
    if (oldMatches?.length !== 1 || oldMatches[0] !== oldRow || matches === undefined) return undefined;
    if (matches.length !== 1 || target && target.row !== matches[0]) return undefined;
    target = { sheet: mapped.current, row: matches[0] };
  }
  return target;
}

function targetLocator(sheets: SheetMap, indexes: Map<string, Map<string, number>>, witnesses: readonly WorkbookRowKeyWitness[], index: ReturnType<typeof rowIndex>) {
  const { rowFor, keyedRows } = index;
  const targets = new Map<string, { sheet: EditableWorkbookWire['sheets'][number]; row: EditableWorkbookWire['sheets'][number]['rows'][number] }>();
  const reverseTargets = new Map<string, string>();
  const witnessesByRow = new Map<string, WorkbookRowKeyWitness[]>();
  for (const witness of witnesses) {
    const id = JSON.stringify([witness.sheetId, witness.rowId]);
    const group = witnessesByRow.get(id) ?? [];
    group.push(witness); witnessesByRow.set(id, group);
  }
  return (sheetId: string, rowId: string) => {
    const identity = JSON.stringify([sheetId, rowId]);
    if (targets.has(identity)) return targets.get(identity);
    const mapped = sheets.get(sheetId), oldRow = mapped && rowFor(mapped.old, rowId);
    if (!mapped || !oldRow || (indexes.get(sheetId)?.get(rowId) ?? -1) < (mapped.old.headerRow ?? 1)) return undefined;
    const proofs = witnessesByRow.get(identity) ?? [];
    const target = resolveProofs(mapped, oldRow, proofs, keyedRows);
    if (target) {
      const destination = JSON.stringify([target.sheet.id, target.row.id]);
      const previous = reverseTargets.get(destination);
      if (previous !== undefined && previous !== identity) return undefined;
      reverseTargets.set(destination, identity);
      targets.set(identity, target);
    }
    return target;
  };
}

function addOwnedColumn(source: Sheet, column: number, sheet: Sheet) {
  const binding = source.columnBindings?.[column];
  if (!binding || !sheet.columnBindings || sheet.rows.some(row => row.cells.length !== sheet.width)) return undefined;
  const index = sheet.width++;
  sheet.columnBindings.push({ ...structuredClone(binding), sourceColumn: index });
  sheet.rows.forEach((row, rowIndex) => row.cells.push({ value: rowIndex === (sheet.headerRow ?? 1) - 1 ? binding.sourceHeader : null }));
  return index;
}

function copyOwnedCell(owner: ReturnType<typeof capturedOwners>['owners'][number], source: Sheet, target: { sheet: Sheet; row: Row }, index: ReturnType<typeof rowIndex>) {
  const { indexedColumns, columnsBySheet, rowFor } = index;
  const oldRow = rowFor(source, owner.rowId);
  if (!oldRow) return false;
  const sourceColumns = indexedColumns(source, owner.fieldId);
  let targetColumns = indexedColumns(target.sheet, owner.fieldId);
  if (sourceColumns.length !== 1 || targetColumns.length > 1) return false;
  const oldCell = oldRow.cells[sourceColumns[0]];
  if (!oldCell || owner.owner.owner === 'relay' && !same(oldCell.value, owner.owner.value)) return false;
  if (!targetColumns.length) {
    const added = addOwnedColumn(source, sourceColumns[0], target.sheet);
    if (added === undefined) return false;
    targetColumns = [added];
    columnsBySheet.get(target.sheet)?.set(owner.fieldId, targetColumns);
  }
  const cell = target.row.cells[targetColumns[0]];
  Object.assign(cell, structuredClone(oldCell));
  for (const name of ['richText', 'hyperlink', 'tooltip'] as const) if (oldCell[name] === undefined) delete cell[name];
  return true;
}

export function syncByCapturedKeys(workbook: EditableWorkbookWire, incoming: EditableWorkbookWire,
  ownership: WorkbookOwnership, witnesses: readonly WorkbookRowKeyWitness[]) {
  const next = structuredClone(incoming), relocated: WorkbookOwnership = {}, movedWitnesses: WorkbookRowKeyWitness[] = [];
  const { owners, indexes } = capturedOwners(workbook, ownership);
  const sheets = mapSheets(workbook, next, owners, witnesses);
  if (!sheets) return undefined;
  const index = rowIndex();
  const locate = targetLocator(sheets, indexes, witnesses, index);
  for (const owner of owners) {
    const target = locate(owner.sheetId, owner.rowId), source = sheets.get(owner.sheetId);
    if (!target || !source || !copyOwnedCell(owner, source.old, target, index)) return undefined;
    const id = address(target.sheet.id, target.row.id, owner.fieldId);
    if (relocated[id] !== undefined) return undefined;
    relocated[id] = owner.owner;
  }
  for (const witness of witnesses) {
    const target = locate(witness.sheetId, witness.rowId);
    if (target === undefined) return undefined;
    movedWitnesses.push({ ...witness, sheetId: target.sheet.id, rowId: target.row.id });
  }
  return { workbook: next, ownership: relocated, witnesses: movedWitnesses };
}
