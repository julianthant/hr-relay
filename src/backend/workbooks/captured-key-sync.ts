import { z } from 'zod';
import type { WorkbookReplayContext } from '../../models/dashboard/workbook-library.js';
import { WorkbookLibraryError } from './workbook-library-error.js';
import type { EditableWorkbookWire } from '../../models/dashboard/workbooks.js';
import type { WorkbookOwnership } from './master-changes.js';
import { canonicalJsonStringify } from '../../rules/validation/canonical-json.js';
import { exactSourceHeaderIndex, spreadsheetSourceHeader } from '../../rules/spreadsheets/column-mapping.js';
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
type Binding = NonNullable<Sheet['columnBindings']>[number];
type SyncProof = {
  owners: ReturnType<typeof capturedOwners>['owners'];
  ownedSheets?: ReadonlySet<string>;
  witnesses: readonly WorkbookRowKeyWitness[];
  verifyLayout: boolean;
  keyFieldId?: string;
};

const addressSchema = z.tuple([z.string(), z.string(), z.string()]);

export function decodeOwnerAddress(id: string) {
  let decoded: unknown;
  try { decoded = JSON.parse(id); } catch (cause) { throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT', { cause }); }
  const parsed = addressSchema.safeParse(decoded);
  if (!parsed.success) throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT', { cause: parsed.error });
  return parsed.data;
}

function capturedOwners(workbook: EditableWorkbookWire, ownership: WorkbookOwnership) {
  const indexes = new Map<string, Map<string, number>>();
  const ownedSheets = new Set<string>();
  for (const sheet of workbook.sheets) indexes.set(sheet.id, new Map<string, number>(sheet.rows.map((row, index) => [row.id, index])));
  const owners = Object.entries(ownership).flatMap(([id, owner]) => {
    const [sheetId, rowId, fieldId] = decodeOwnerAddress(id);
    ownedSheets.add(sheetId);
    const sheet = workbook.sheets.find(sheet => sheet.id === sheetId);
    const rowIndex = indexes.get(sheetId)?.get(rowId) ?? -1;
    return sheet !== undefined && rowIndex >= (sheet.headerRow ?? 1) ? [{ sheetId, rowId, fieldId, owner }] : [];
  });
  return { owners, ownedSheets, indexes };
}

function hasMappedFields(bindings: Binding[] | undefined) {
  return bindings?.some(binding => binding.fieldId !== null) === true;
}

function needsExactHeader(bindings: Binding[] | undefined) {
  if (bindings === undefined) return true;
  const labels = new Set<string>(), repeated = new Set<string>();
  for (const { sourceHeader } of bindings) {
    if (labels.has(sourceHeader)) repeated.add(sourceHeader);
    labels.add(sourceHeader);
  }
  return bindings.every(binding => binding.fieldId === null) ||
    bindings.some(binding => binding.fieldId !== null && repeated.has(binding.sourceHeader));
}

export function preparedSheetLayoutsMatch(workbook: EditableWorkbookWire, incoming: EditableWorkbookWire): boolean {
  return workbook.sheets.every(old => {
    const matches = incoming.sheets.filter(sheet => sheet.name === old.name);
    if (matches.length === 0) return !hasSavedHeader(old);
    return matches.length === 1 && (!needsExactHeader(old.columnBindings) ||
      exactSourceHeaderIndex(old, matches[0], !hasMappedFields(old.columnBindings)) !== undefined);
  });
}

function hasSavedHeader(sheet: Sheet) {
  return sheet.columnBindings !== undefined || sheet.headerRow !== undefined || sheet.sourceHeaderRow !== undefined;
}

function bindExactHeader(current: Sheet, bindings: Binding[] | undefined, index: number) {
  if (current.columnBindings !== undefined && !same(current.columnBindings, bindings)) return false;
  current.headerRow = index + 1;
  current.sourceHeaderRow = current.rows[index].sourceRow ?? index + 1;
  if (bindings !== undefined) current.columnBindings = bindings.map((binding, sourceColumn) => ({ ...binding, sourceColumn }));
  return true;
}

function newBindingId(sheet: Sheet, column: number, reserved: ReadonlySet<string>) {
  let id = `${sheet.id}:column:${column}`;
  while (reserved.has(id)) id += ':sync';
  return id;
}

type HeaderText = (cell: Row['cells'][number]) => Row['cells'][number]['value'];
type HeaderValue = ReturnType<HeaderText>;

function mappedColumns(current: Sheet, bindings: Binding[], header: Row, { text, verified }: { text: HeaderText; verified?: Map<number, Binding> }) {
  const verifyLayout = verified !== undefined;
  const reserved = new Set(verifyLayout ? bindings.map(binding => binding.id) : []);
  const repeated = new Set<Row['cells'][number]['value']>();
  const seen = new Set<Row['cells'][number]['value']>();
  for (const cell of header.cells) {
    const value = text(cell);
    if (seen.has(value)) repeated.add(value);
    seen.add(value);
  }
  return header.cells.map((cell, index) => {
    const value = text(cell);
    const proved = verified?.get(index);
    if (proved !== undefined) return { ...proved, sourceColumn: index };
    const matches = bindings.filter(binding => binding.sourceHeader === value);
    if (matches.length === 1 && (!verifyLayout || (matches[0].fieldId === null && !repeated.has(value)))) {
      return { ...matches[0], sourceColumn: index };
    }
    return { id: newBindingId(current, index, reserved), sourceColumn: index, sourceHeader: typeof value === 'string' ? value : '',
      fieldId: null, basis: 'unmapped' as const };
  });
}

function sameHeaderValue(left: HeaderValue, right: HeaderValue) {
  return left === right || (left !== null && right !== null && typeof left === 'object' && typeof right === 'object' && left.value === right.value);
}

export function hasDuplicateHeader(sheet: Sheet, column: number) {
  const cells = sheet.rows[(sheet.headerRow ?? 1) - 1]?.cells;
  if (cells === undefined) return false;
  const cell = cells[column];
  return cell !== undefined && cells.some((candidate, index) => index !== column && sameHeaderValue(candidate.value, cell.value));
}

function capturedHeaders(old: Sheet, bindings: Binding[], mapped: Binding[]) {
  const original = old.rows[(old.headerRow ?? 1) - 1];
  if (original === undefined) return undefined;
  const values = new Map<Binding, HeaderValue>();
  for (const binding of mapped) {
    const cell = original.cells[bindings.indexOf(binding)];
    if (!cell || bindings.filter(candidate => candidate.sourceHeader === binding.sourceHeader).length !== 1) return undefined;
    const { value } = cell;
    const legacyDate = value !== null && typeof value === 'object' && value.value.slice(0, 10) === binding.sourceHeader;
    if (spreadsheetSourceHeader(value) !== binding.sourceHeader && !legacyDate) return undefined;
    if (original.cells.filter(candidate => sameHeaderValue(candidate.value, value)).length !== 1) return undefined;
    values.set(binding, value);
  }
  return values;
}

function verifiedColumns(header: Row, captured: Map<Binding, HeaderValue>) {
  const verified = new Map<number, Binding>();
  for (const [binding, value] of captured) {
    const matchesValue = (cell: Row['cells'][number]) => sameHeaderValue(cell.value, value);
    const first = header.cells.findIndex(matchesValue);
    const displayMatches = header.cells.filter(cell => spreadsheetSourceHeader(cell.value) === binding.sourceHeader);
    if (displayMatches.length > 1 || first !== header.cells.findLastIndex(matchesValue)) return undefined;
    if (first < 0) {
      const originalLabel = spreadsheetSourceHeader(value);
      if (displayMatches.length || header.cells.some(cell => spreadsheetSourceHeader(cell.value) === originalLabel)) return undefined;
      continue;
    }
    verified.set(first, binding);
  }
  return verified;
}

function hasConflictingKeyDuplicates(old: Sheet, current: Sheet, { key, value, headerIndex }: {
  key: Binding; value: HeaderValue; headerIndex: number;
}) {
  const headerRow = old.headerRow ?? 1;
  const sourceRow = old.sourceHeaderRow ?? old.rows[headerRow - 1]?.sourceRow ?? headerRow;
  const matchesValue = (cell: Row['cells'][number]) => sameHeaderValue(cell.value, value);
  return current.rows.some((row, index) => (index < headerIndex || (row.sourceRow ?? index + 1) === sourceRow) && (
    row.cells.findIndex(matchesValue) !== row.cells.findLastIndex(matchesValue) ||
    row.cells.filter(cell => spreadsheetSourceHeader(cell.value) === key.sourceHeader).length > 1
  ));
}

function bindMapped(old: Sheet, current: Sheet, bindings: Binding[], { owners, witnesses, verifyLayout, keyFieldId }: SyncProof) {
  const mapped = bindings.filter(binding => binding.fieldId !== null);
  const ownedFields = new Set(owners.filter(owner => owner.sheetId === old.id).map(owner => owner.fieldId));
  const keyFields = new Set(witnesses.filter(witness => witness.sheetId === old.id).map(witness => witness.keyFieldId));
  if (keyFieldId !== undefined) keyFields.add(keyFieldId);
  const anchors = mapped.filter(binding => keyFieldId !== undefined ? binding.fieldId === keyFieldId
    : binding.fieldId !== null && (!ownedFields.has(binding.fieldId) || keyFields.has(binding.fieldId)));
  if (anchors.length === 0 || new Set(mapped.map(binding => binding.sourceHeader)).size !== mapped.length) return false;
  const captured = verifyLayout ? capturedHeaders(old, bindings, mapped) : undefined;
  if (verifyLayout && captured === undefined) return false;
  const text = (cell: Row['cells'][number]) => verifyLayout ? spreadsheetSourceHeader(cell.value) : cell.value;
  const headers = current.rows.flatMap((row, index) => anchors.every(binding => {
    const value = captured?.get(binding);
    return row.cells.filter(cell => value === undefined ? cell.value === binding.sourceHeader : sameHeaderValue(cell.value, value)).length === 1;
  }) ? [index] : []);
  if (headers.length !== 1) return false;
  const [headerIndex] = headers;
  if (anchors.some(key => {
    const value = captured?.get(key);
    return value !== undefined && key.fieldId !== null && keyFields.has(key.fieldId) &&
      hasConflictingKeyDuplicates(old, current, { key, value, headerIndex });
  })) return false;
  const header = current.rows[headerIndex];
  const verified = captured === undefined ? undefined : verifiedColumns(header, captured);
  if (verifyLayout && verified === undefined) return false;
  current.headerRow = headerIndex + 1;
  current.sourceHeaderRow = (verifyLayout ? header.sourceRow : undefined) ?? current.headerRow;
  current.columnBindings = mappedColumns(current, bindings, header, { text, verified });
  return true;
}

function bindSheet(old: Sheet, current: Sheet, proof: SyncProof) {
  const { columnBindings } = old;
  const mapped = columnBindings !== undefined && hasMappedFields(columnBindings);
  if (!mapped && (proof.owners.some(owner => owner.sheetId === old.id) || proof.witnesses.some(witness => witness.sheetId === old.id))) return false;
  if (proof.verifyLayout) {
    const index = exactSourceHeaderIndex(old, current, !mapped && proof.ownedSheets?.has(old.id) === false);
    if (index !== undefined) return bindExactHeader(current, columnBindings, index);
    if (current.columnBindings !== undefined || needsExactHeader(columnBindings)) return false;
  }
  return mapped ? bindMapped(old, current, columnBindings, proof) : 'skip';
}

export function bindKeyedSheet(workbook: EditableWorkbookWire, current: Sheet, keyFieldId: string) {
  const sources = workbook.sheets.filter(sheet => sheet.name === current.name);
  return sources.length === 1 && columns(sources[0], keyFieldId).length === 1 &&
    bindSheet(sources[0], current, { owners: [], witnesses: [], verifyLayout: true, keyFieldId }) === true &&
    columns(current, keyFieldId).length === 1;
}

function mapSheets(workbook: EditableWorkbookWire, next: EditableWorkbookWire, proof: SyncProof) {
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
    const bound = bindSheet(old, current, proof);
    if (!bound) return undefined;
    if (bound === 'skip') continue;
    sheets.set(old.id, { old, current });
  }
  if (proof.verifyLayout && workbook.sheets.some(sheet => hasSavedHeader(sheet) && !sheets.has(sheet.id))) return undefined;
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

export function addOwnedColumn(source: Sheet, column: number, sheet: Sheet, mode: 'current' | 'captured-replay' | 'typed-replay') {
  const binding = source.columnBindings?.[column];
  if (!binding || !sheet.columnBindings) return undefined;
  const header = mode === 'current' ? source.rows[(source.headerRow ?? 1) - 1]?.cells[column] : { value: binding.sourceHeader };
  if (!header) return undefined;
  if (mode !== 'typed-replay' && sheet.rows.some(row => row.cells.length !== sheet.width)) return undefined;
  const index = sheet.width++;
  sheet.columnBindings.push({ ...binding, sourceColumn: mode === 'captured-replay' ? index : binding.sourceColumn });
  sheet.rows.forEach((row, rowIndex) => row.cells.push(rowIndex === (sheet.headerRow ?? 1) - 1 ? structuredClone(header) : { value: null }));
  return index;
}

function copyCellContent(cell: Row['cells'][number], oldCell: Row['cells'][number]) {
  Object.assign(cell, structuredClone(oldCell));
  for (const name of ['richText', 'hyperlink', 'tooltip'] as const) if (oldCell[name] === undefined) delete cell[name];
}

function copyOwnedCell(owner: ReturnType<typeof capturedOwners>['owners'][number], source: Sheet, target: { sheet: Sheet; row: Row },
  { index, verifyLayout }: { index: ReturnType<typeof rowIndex>; verifyLayout: boolean }) {
  const { indexedColumns, columnsBySheet, rowFor } = index;
  const oldRow = rowFor(source, owner.rowId);
  if (!oldRow) return false;
  const sourceColumns = indexedColumns(source, owner.fieldId);
  let targetColumns = indexedColumns(target.sheet, owner.fieldId);
  if (sourceColumns.length !== 1 || targetColumns.length > 1) return false;
  const oldCell = oldRow.cells[sourceColumns[0]];
  if (!oldCell || owner.owner.owner === 'relay' && !same(oldCell.value, owner.owner.value)) return false;
  if (!targetColumns.length) {
    const added = addOwnedColumn(source, sourceColumns[0], target.sheet, verifyLayout ? 'current' : 'captured-replay');
    if (added === undefined) return false;
    targetColumns = [added];
    columnsBySheet.get(target.sheet)?.set(owner.fieldId, targetColumns);
  }
  if (verifyLayout && (hasDuplicateHeader(source, sourceColumns[0]) || hasDuplicateHeader(target.sheet, targetColumns[0]))) return false;
  copyCellContent(target.row.cells[targetColumns[0]], oldCell);
  return true;
}

export function syncByCapturedKeys(workbook: EditableWorkbookWire, incoming: EditableWorkbookWire,
  { ownership, witnesses, verifyLayout }: Pick<SyncProof, 'witnesses' | 'verifyLayout'> & { ownership: WorkbookOwnership }) {
  const next = structuredClone(incoming), relocated: WorkbookOwnership = {}, movedWitnesses: WorkbookRowKeyWitness[] = [];
  const { owners, ownedSheets, indexes } = capturedOwners(workbook, ownership);
  const sheets = mapSheets(workbook, next, { owners, ownedSheets, witnesses, verifyLayout });
  if (!sheets) return undefined;
  const index = rowIndex();
  const locate = targetLocator(sheets, indexes, witnesses, index);
  for (const owner of owners) {
    const target = locate(owner.sheetId, owner.rowId), source = sheets.get(owner.sheetId);
    if (!target || !source || !copyOwnedCell(owner, source.old, target, { index, verifyLayout })) return undefined;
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
