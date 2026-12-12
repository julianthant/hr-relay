import { cellText } from '../../../../rules/spreadsheets/cell-text.js';
import type { EditableSheet } from '../../../../rules/spreadsheets/workbook-io.js';
import { columnName } from '../spreadsheet-editor-model.js';
import { setSpreadsheetColumnField, spreadsheetHeaderRow } from '../spreadsheet-column-import-model.js';
import type { Field } from './sheets-v2-model.js';

export type Mapping = Readonly<Record<string, string | null>>;
export interface Cell { readonly text: string; readonly fill?: string; readonly align?: 'right' }
export interface Dataset { readonly headers: readonly string[]; readonly rows: readonly (readonly Cell[])[] }

function headersOf(sheet: EditableSheet, header: number): readonly string[] {
  const cells = sheet.rows[header - 1].cells;
  const used = new Set<string>(), lastSuffix = new Map<string, number>();
  return Array.from({ length: sheet.width }, (_, column) => {
    const text = cellText(cells[column]).trim() || `Column ${columnName(column)}`;
    let label = text;
    if (used.has(label)) {
      let count = lastSuffix.get(text) ?? 1;
      do { label = `${text} (${++count})`; } while (used.has(label));
      lastSuffix.set(text, count);
    }
    used.add(label);
    return label;
  });
}

export function datasetOf(sheet: EditableSheet): Dataset {
  const header = spreadsheetHeaderRow(sheet), headers = headersOf(sheet, header);
  return { headers, rows: sheet.rows.slice(header).map(row => headers.map((_, column): Cell => {
    const cell = row.cells[column], value = cell?.value;
    return { text: cell ? cellText(cell) : '', fill: cell?.background, align: typeof value === 'number' ? 'right' : undefined };
  })) };
}
export const mappingOf = (sheet: EditableSheet, fields: readonly Field[]): Mapping => {
  const headers = headersOf(sheet, spreadsheetHeaderRow(sheet));
  return Object.fromEntries(fields.map(field => { const column = sheet.columnBindings?.findIndex(binding => binding.fieldId === field.key) ?? -1; return [field.key, column < 0 ? null : headers[column]]; }));
};
export function withMapping(sheet: EditableSheet, patch: Readonly<Record<string, string | null>>): EditableSheet {
  const headers = headersOf(sheet, spreadsheetHeaderRow(sheet));
  return Object.entries(patch).reduce((current, [fieldId, header]) => {
    const cleared = current.columnBindings?.flatMap((binding, column) => binding.fieldId === fieldId ? [column] : []).reduce((next, column) => setSpreadsheetColumnField(next, column, null), current) ?? current;
    return header === null ? cleared : setSpreadsheetColumnField(cleared, headers.indexOf(header), fieldId);
  }, sheet);
}
export function samplesOf(dataset: Dataset, column: number): string {
  const samples: string[] = [];
  for (const row of dataset.rows) {
    if (row[column].text) samples.push(row[column].text);
    if (samples.length === 2) break;
  }
  return samples.join(', ');
}
export const matchedCount = (fields: readonly Field[], mapping: Mapping): number => fields.filter(field => mapping[field.key]).length;

export const PREVIEW_ROW_HEIGHT = 28;
export const PREVIEW_GUTTER_WIDTH = 60;

export function previewWindow(length: number, offset: number, viewport: number, size: number) {
  const start = Math.min(length, Math.max(0, Math.floor(offset / size) - 2));
  const end = Math.min(length, start + Math.ceil(viewport / size) + 5);
  return { start, end, before: start * size, after: (length - end) * size };
}
