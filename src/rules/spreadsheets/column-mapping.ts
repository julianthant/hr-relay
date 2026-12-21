import { SPREADSHEET_FIELDS, fieldForSpreadsheetHeader, spreadsheetHeaderKey } from '../../models/fields/workbook-fields.js';
import { cellText } from './cell-text.js';
import type { EditableSheet, EditableWorkbook, SheetCell } from './workbook-io.js';

const headersOf = (sheet: EditableSheet): string =>
  JSON.stringify(sheet.rows[(sheet.headerRow ?? 1) - 1]?.cells.map(({ value }) => [typeof value, value]));

export function spreadsheetSourceHeader(value: SheetCell['value'] | Readonly<{ type: 'date'; value: string }>): string {
  if (value instanceof Date) return value.toISOString();
  return typeof value === 'object' ? value?.value ?? '' : String(value);
}

type HeaderValue = Exclude<SheetCell['value'], Date> | Readonly<{ type: 'date'; value: string }>;
type HeaderLayout = Readonly<{
  width: number;
  headerRow?: number;
  sourceHeaderRow?: number;
  rows: readonly Readonly<{ sourceRow?: number; cells: readonly Readonly<{ value: HeaderValue }>[] }>[];
}>;

const sourceRowOf = (entry: HeaderLayout['rows'][number], index: number) => entry.sourceRow ?? index + 1;

function sourceHeaderIndex(sheet: HeaderLayout, sourceRow: number) {
  const atSourceRow = (entry: HeaderLayout['rows'][number], index: number) => sourceRowOf(entry, index) === sourceRow;
  const index = sheet.rows.findIndex(atSourceRow);
  if (index < 0 || index !== sheet.rows.findLastIndex(atSourceRow)) return undefined;
  if (sheet.headerRow !== undefined && sheet.headerRow !== index + 1) return undefined;
  if (sheet.sourceHeaderRow !== undefined && sheet.sourceHeaderRow !== sourceRow) return undefined;
  return index;
}

function sameRowValues(row: HeaderLayout['rows'][number], candidate: HeaderLayout['rows'][number]) {
  return row.cells.length === candidate.cells.length &&
    row.cells.every(({ value }, column) => sameHeaderValue(value, candidate.cells[column].value));
}

function sameSourceGrid(saved: HeaderLayout, incoming: HeaderLayout) {
  return saved.rows.length === incoming.rows.length && saved.rows.every((row, index) => {
    const candidate = incoming.rows[index];
    return sourceRowOf(row, index) === sourceRowOf(candidate, index) && row.cells.length === saved.width && sameRowValues(row, candidate);
  });
}

export function exactSourceHeaderIndex(saved: HeaderLayout, incoming: HeaderLayout, allowUnchangedBlank?: boolean): number | undefined {
  const row = saved.headerRow ?? 1, header = saved.rows[row - 1];
  if (!header || saved.width !== incoming.width || header.cells.length !== saved.width) return undefined;
  const sourceRow = saved.sourceHeaderRow ?? sourceRowOf(header, row - 1);
  if (header.sourceRow !== undefined && header.sourceRow !== sourceRow) return undefined;
  if (saved.rows.some((entry, index) => index !== row - 1 && sourceRowOf(entry, index) === sourceRow)) return undefined;
  const index = sourceHeaderIndex(incoming, sourceRow);
  if (index === undefined) return undefined;
  if (header.cells.every(cell => spreadsheetSourceHeader(cell.value).trim() === '')) {
    return allowUnchangedBlank && index === row - 1 && sameSourceGrid(saved, incoming) ? index : undefined;
  }
  return sameRowValues(header, incoming.rows[index]) ? index : undefined;
}

function sameHeaderValue(left: HeaderValue, right: HeaderValue): boolean {
  if (left === right) return true;
  return left !== null && right !== null && typeof left === 'object' && typeof right === 'object' && left.value === right.value;
}

export function sameHeaderWorksheets(workbook: EditableWorkbook, worksheetId: string): readonly string[] {
  const source = workbook.sheets.find(sheet => sheet.id === worksheetId);
  if (!source?.columnBindings) return [];
  const headers = headersOf(source);
  return workbook.sheets.filter(sheet => sheet.columnBindings && headersOf(sheet) === headers).map(sheet => sheet.id);
}

export function copyColumnMapping(workbook: EditableWorkbook, worksheetId: string): EditableWorkbook {
  const source = workbook.sheets.find(sheet => sheet.id === worksheetId)?.columnBindings;
  if (!source) throw new Error('SPREADSHEET_COLUMN_BINDING_UNAVAILABLE');
  const targets = new Set(sameHeaderWorksheets(workbook, worksheetId));
  return { ...workbook, sheets: workbook.sheets.map(sheet => !targets.has(sheet.id) || sheet.id === worksheetId ? sheet
    : { ...sheet, columnBindings: sheet.columnBindings?.map((binding, column) => ({ ...binding, fieldId: source[column].fieldId, basis: source[column].basis })) }) };
}

function columnBindingsAt(sheet: EditableSheet, row: number) {
  return Array.from({ length: sheet.width }, (_, column) => {
    const previous = sheet.columnBindings?.[column];
    return { id: previous?.id ?? `${sheet.id}:column:${column}`, sourceColumn: previous ? previous.sourceColumn : column,
      sourceHeader: spreadsheetSourceHeader(sheet.rows[row - 1].cells[column].value), fieldId: null, basis: 'unmapped' as const };
  });
}

function sourceHeaderRow(sheet: EditableSheet, row: number): number | undefined {
  return sheet.rows[row - 1].sourceRow ??
    (sheet.sourceHeaderRow === undefined ? undefined : sheet.sourceHeaderRow + row - spreadsheetHeaderRow(sheet));
}

export function initializeMissingColumnBindings(document: EditableWorkbook, sheetId: string): EditableWorkbook {
  return { ...document, sheets: document.sheets.map(sheet => {
    if (sheet.id !== sheetId || sheet.columnBindings !== undefined) return sheet;
    const row = spreadsheetHeaderRow(sheet);
    const source = sourceHeaderRow(sheet, row);
    return { ...sheet, ...(source === undefined ? {} : { sourceHeaderRow: source }), columnBindings: columnBindingsAt(sheet, row) };
  }) };
}

export function prepareLinkedWorkbookColumns(document: EditableWorkbook): EditableWorkbook {
  return { ...document, sheets: document.sheets.map(sheet => {
    if (sheet.columnBindings !== undefined) return sheet;
    const row = sheet.headerRow ?? suggestedHeaderRow(sheet);
    return prepareHeader(sheet, row, true);
  }) };
}

export function spreadsheetHeaderRow(sheet: EditableSheet): number {
  const row = sheet.headerRow ?? 1;
  if (!Number.isSafeInteger(row) || row < 1 || row > sheet.rows.length) throw new Error('SPREADSHEET_HEADER_ROW_INVALID');
  return row;
}
export function setSpreadsheetHeaderRow(sheet: EditableSheet, row: number) {
  return prepareHeader(sheet, row, false);
}

type ColumnSuggestion = { fieldId: string | null; basis: 'header' | 'values' | 'unmapped' };
type HeaderDiagnostics =
  | { kind: 'invalid-header'; reason: 'row-out-of-range' | 'width-mismatch' | 'blank-header' }
  | { kind: 'ready'; suggestions: readonly ColumnSuggestion[];
      ambiguities: readonly { column: number; fieldIds: readonly string[] }[] };

export function spreadsheetHeaderDiagnostics(sheet: EditableSheet, row = sheet.headerRow ?? 1): HeaderDiagnostics {
  const header = sheet.rows[row - 1];
  if (!Number.isSafeInteger(row) || row < 1 || header === undefined) return { kind: 'invalid-header', reason: 'row-out-of-range' };
  if (sheet.width < 1 || header.cells.length !== sheet.width) return { kind: 'invalid-header', reason: 'width-mismatch' };
  if (header.cells.every(cell => cellText(cell).trim() === '')) return { kind: 'invalid-header', reason: 'blank-header' };
  const candidates = header.cells.map(cell => headerFields.get(spreadsheetHeaderKey(cellText(cell))) ?? []);
  const samples = sheet.rows.slice(row, row + 25);
  const suggestions = candidates.map((fields, column) =>
    suggestFromFields(fields, samples.flatMap(entry => entry.cells[column] ? [cellText(entry.cells[column])] : [])));
  return { kind: 'ready', suggestions, ambiguities: competingColumns(candidates, suggestions) };
}

function competingColumns(candidates: readonly (readonly string[])[], suggestions: readonly ColumnSuggestion[]) {
  const fieldsByColumn = candidates.map((fields, column) => {
    const { fieldId } = suggestions[column];
    return fieldId === null ? fields : [fieldId];
  });
  const counts = new Map<string, number>();
  for (const fields of fieldsByColumn) for (const field of fields) counts.set(field, (counts.get(field) ?? 0) + 1);
  return fieldsByColumn.flatMap((fields, column) => fields.length > 1 || fields.some(field => (counts.get(field) ?? 0) > 1)
    ? [{ column, fieldIds: fields }] : []);
}

function prepareHeader(sheet: EditableSheet, row: number, suppressCompeting: boolean) {
  const diagnostics = spreadsheetHeaderDiagnostics(sheet, row);
  if (diagnostics.kind === 'invalid-header' && diagnostics.reason !== 'blank-header') throw new Error('SPREADSHEET_HEADER_ROW_INVALID');
  const competing = new Set(diagnostics.kind === 'ready' && suppressCompeting ? diagnostics.ambiguities.map(issue => issue.column) : []);
  return { ...sheet, headerRow: row, sourceHeaderRow: sourceHeaderRow(sheet, row) ?? row,
    columnBindings: columnBindingsAt(sheet, row).map((binding, column) => diagnostics.kind === 'ready' && !competing.has(column)
      ? { ...binding, ...diagnostics.suggestions[column] } : binding),
  };
}
function suggestedHeaderRow(sheet: EditableSheet): number {
  let header = 1, best = 0;
  sheet.rows.slice(0, 50).forEach((row, index) => {
    const fields = new Set(row.cells.flatMap(cell => {
      const field = fieldForSpreadsheetHeader(cellText(cell));
      return field ? [field.id] : [];
    }));
    if (fields.size > best) { best = fields.size; header = index + 1; }
  });
  return header;
}

export function prepareSpreadsheetColumns(document: EditableWorkbook): EditableWorkbook {
  return { ...document, sheets: document.sheets.map(sheet =>
    setSpreadsheetHeaderRow({ ...sheet, hidden: [], columnBindings: undefined }, suggestedHeaderRow(sheet))) };
}
const headerFields = new Map<string, string[]>();
for (const field of SPREADSHEET_FIELDS) {
  for (const key of new Set([field.label, ...field.aliases].map(spreadsheetHeaderKey))) {
    if (key) headerFields.set(key, [...(headerFields.get(key) ?? []), field.id]);
  }
}
const unmapped = Object.freeze({ fieldId: null, basis: 'unmapped' } as const);

export function suggestSpreadsheetField(header: string, samples: readonly string[]): ColumnSuggestion {
  return suggestFromFields(headerFields.get(spreadsheetHeaderKey(header)) ?? [], samples);
}

function suggestFromFields(fields: readonly string[], samples: readonly string[]): ColumnSuggestion {
  if (fields.length === 1) return { fieldId: fields[0], basis: 'header' };
  if (fields.length > 1) return unmapped;
  const values = samples.map(value => value.trim()).filter(Boolean);
  if (values.length && values.every(value => /^10\d{6}$/u.test(value))) return { fieldId: 'eid', basis: 'values' };
  if (values.length && values.every(value => /^T\d+$/u.test(value))) return { fieldId: 'transactionNumber', basis: 'values' };
  return unmapped;
}
