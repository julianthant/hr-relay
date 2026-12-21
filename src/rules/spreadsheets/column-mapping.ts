import { fieldForSpreadsheetHeader } from '../../models/fields/workbook-fields.js';
import { cellText } from './cell-text.js';
import type { EditableSheet, EditableWorkbook } from './workbook-io.js';

const headersOf = (sheet: EditableSheet): string =>
  JSON.stringify(Array.from({ length: sheet.width }, (_, column) => cellText(sheet.rows[(sheet.headerRow ?? 1) - 1]?.cells[column] ?? { value: null }).trim()));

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
      sourceHeader: cellText(sheet.rows[row - 1].cells[column]).trim(), fieldId: null, basis: 'unmapped' as const };
  });
}

export function initializeMissingColumnBindings(document: EditableWorkbook, sheetId: string): EditableWorkbook {
  return { ...document, sheets: document.sheets.map(sheet => sheet.id !== sheetId || sheet.columnBindings !== undefined ? sheet
    : { ...sheet, columnBindings: columnBindingsAt(sheet, spreadsheetHeaderRow(sheet)) }) };
}

export function prepareLinkedWorkbookColumns(document: EditableWorkbook): EditableWorkbook {
  return { ...document, sheets: document.sheets.map(sheet => {
    if (sheet.columnBindings !== undefined) return sheet;
    const prepared = setSpreadsheetHeaderRow(sheet, sheet.headerRow ?? suggestedHeaderRow(sheet));
    const counts = new Map<string, number>();
    for (const { fieldId } of prepared.columnBindings) {
      if (fieldId !== null) counts.set(fieldId, (counts.get(fieldId) ?? 0) + 1);
    }
    return { ...prepared, columnBindings: prepared.columnBindings.map(binding => binding.fieldId !== null && (counts.get(binding.fieldId) ?? 0) > 1
      ? { ...binding, fieldId: null, basis: 'unmapped' as const } : binding) };
  }) };
}

export function spreadsheetHeaderRow(sheet: EditableSheet): number {
  const row = sheet.headerRow ?? 1;
  if (!Number.isSafeInteger(row) || row < 1 || row > sheet.rows.length) throw new Error('SPREADSHEET_HEADER_ROW_INVALID');
  return row;
}
export function setSpreadsheetHeaderRow(sheet: EditableSheet, row: number) {
  if (!Number.isSafeInteger(row) || row < 1 || row > sheet.rows.length) throw new Error('SPREADSHEET_HEADER_ROW_INVALID');
  return { ...sheet, headerRow: row,
    sourceHeaderRow: sheet.sourceHeaderRow === undefined ? undefined : sheet.sourceHeaderRow + row - spreadsheetHeaderRow(sheet),
    columnBindings: columnBindingsAt(sheet, row).map((binding, column) => {
      const samples = sheet.rows.slice(row, row + 25).map(entry => cellText(entry.cells[column]));
      return { ...binding, ...suggestSpreadsheetField(binding.sourceHeader, samples) };
    }),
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
export function suggestSpreadsheetField(header: string, samples: readonly string[]): { fieldId: string | null; basis: 'header' | 'values' | 'unmapped' } {
  const field = fieldForSpreadsheetHeader(header);
  if (field) return { fieldId: field.id, basis: 'header' };
  const values = samples.map(value => value.trim()).filter(Boolean);
  if (values.length && values.every(value => /^10\d{6}$/u.test(value))) return { fieldId: 'eid', basis: 'values' };
  if (values.length && values.every(value => /^T\d+$/u.test(value))) return { fieldId: 'transactionNumber', basis: 'values' };
  return { fieldId: null, basis: 'unmapped' };
}
