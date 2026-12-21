import { spreadsheetHeaderRow } from '../../../rules/spreadsheets/column-mapping.js';
import { columnName } from './spreadsheet-editor-model.js';
import { cellText } from '../../../rules/spreadsheets/cell-text.js';
import type { EditableSheet, EditableWorkbook } from '../../../rules/spreadsheets/workbook-io.js';
import { spreadsheetField } from '../../../models/fields/workbook-fields.js';
import { spreadsheetEditorField, spreadsheetValueMatches } from './spreadsheet-fields-model.js';
import { CustomRosterFieldIdSchema } from '../../../models/dashboard/workbooks.js';
import { wholeCellEid } from '../../../models/fields/cell-coercion.js';

export function setSpreadsheetColumnField(sheet: EditableSheet, column: number, fieldId: string | null): EditableSheet {
  if (fieldId !== null && !CustomRosterFieldIdSchema.safeParse(fieldId).success) spreadsheetField(fieldId);
  if (!sheet.columnBindings || column < 0 || column >= sheet.width) throw new Error('SPREADSHEET_COLUMN_BINDING_UNAVAILABLE');
  return { ...sheet, columnBindings: sheet.columnBindings.map((binding, index) => index === column ? { ...binding, fieldId, basis: fieldId === null ? 'unmapped' : 'manual' } : binding) };
}
export function spreadsheetColumnValueErrors(sheet: EditableSheet, column: number): number {
  const binding = sheet.columnBindings?.[column];
  if (!binding?.fieldId) return 0;
  return sheet.rows.slice(spreadsheetHeaderRow(sheet)).filter(row => !spreadsheetValueMatches(binding.fieldId!, cellText(row.cells[column]))).length;
}
export function spreadsheetColumnErrors(document: EditableWorkbook): readonly string[] {
  const errors: string[] = [];
  let selected = 0;
  for (const sheet of document.sheets) {
    spreadsheetHeaderRow(sheet);
    const fields = new Set<string>(), hidden = new Set(sheet.hidden);
    for (let column = 0; column < sheet.width; column++) {
      if (hidden.has(column)) continue;
      selected++;
      const binding = sheet.columnBindings?.[column];
      if (!binding?.fieldId) continue;
      const field = spreadsheetEditorField(binding.fieldId, binding.sourceHeader || cellText(sheet.rows[spreadsheetHeaderRow(sheet) - 1].cells[column]));
      if (fields.has(field.id)) errors.push(`${sheet.name}: ${field.label} is mapped more than once.`);
      fields.add(field.id);
    }
  }
  if (!selected) errors.push('Select at least one column to import.');
  return errors;
}
export function spreadsheetColumnValueIssues(document: EditableWorkbook): readonly string[] {
  return document.sheets.flatMap(sheet => sheet.columnBindings?.flatMap((binding, column) => {
    if (sheet.hidden.includes(column) || !binding.fieldId) return [];
    const field = spreadsheetEditorField(binding.fieldId, binding.sourceHeader || cellText(sheet.rows[spreadsheetHeaderRow(sheet) - 1].cells[column]));
    return sheet.rows.slice(spreadsheetHeaderRow(sheet)).flatMap((row, index) => spreadsheetValueMatches(field.id, cellText(row.cells[column])) ? []
      : [`${sheet.name}, ${row.sourceRow === undefined ? 'current row' : 'row'} ${row.sourceRow ?? spreadsheetHeaderRow(sheet) + index + 1}, column ${columnName(binding.sourceColumn ?? column)}: does not match ${field.label}.`]);
  }) ?? []);
}
export function spreadsheetRowsWithoutEid(document: EditableWorkbook): number {
  return document.sheets.reduce((total, sheet) => {
    const column = sheet.columnBindings?.findIndex((binding, index) => binding.fieldId === 'eid' && !sheet.hidden.includes(index)) ?? -1;
    if (column < 0) return total;
    return total + sheet.rows.slice(spreadsheetHeaderRow(sheet)).filter(row => row.cells.some(cell => cellText(cell).trim())
      && wholeCellEid(cellText(row.cells[column])) === null).length;
  }, 0);
}
export function selectSpreadsheetColumns(document: EditableWorkbook): EditableWorkbook {
  const errors = spreadsheetColumnErrors(document);
  if (errors.length) throw new Error(`SPREADSHEET_COLUMNS_INVALID: ${errors.join(' ')}`);
  return { ...document, sheets: document.sheets.flatMap(sheet => {
    const hidden = new Set(sheet.hidden);
    const selected = Array.from({ length: sheet.width }, (_, column) => column).filter(column => !hidden.has(column));
    if (!selected.length) return [];
    const header = spreadsheetHeaderRow(sheet);
    return [{ ...sheet, width: selected.length, hidden: [], headerRow: 1, sourceHeaderRow: sheet.sourceHeaderRow ?? header,
      columnBindings: selected.map(column => sheet.columnBindings![column]),
      rows: sheet.rows.slice(header - 1).map(row => ({ ...row, cells: selected.map(column => row.cells[column]) })),
    }];
  }) };
}
