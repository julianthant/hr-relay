import { useEffect, useLayoutEffect, useRef, useState, type UIEvent } from 'react';
import { cellText } from '../../../../rules/spreadsheets/cell-text.js';
import type { EditableSheet, EditableWorkbook } from '../../../../rules/spreadsheets/workbook-io.js';
import { columnName } from '../spreadsheet-editor-model.js';
import { spreadsheetHeaderRow } from '../../../../rules/spreadsheets/column-mapping.js';
import { setSpreadsheetColumnField } from '../spreadsheet-column-import-model.js';
import type { Field } from './sheets-v2-model.js';

export type Mapping = Readonly<Record<string, string | null>>;
export interface Cell { readonly text: string; readonly fill?: string; readonly align?: 'right' }
export interface Dataset { readonly headers: readonly string[]; readonly rows: readonly (readonly Cell[])[] }

export function mappingHeadersOf(sheet: EditableSheet): readonly string[] {
  const cells = sheet.rows[spreadsheetHeaderRow(sheet) - 1].cells;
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
  const header = spreadsheetHeaderRow(sheet), headers = mappingHeadersOf(sheet);
  return { headers, rows: sheet.rows.slice(header).map(row => headers.map((_, column): Cell => {
    const cell = row.cells[column], value = cell?.value;
    return { text: cell ? cellText(cell) : '', fill: cell?.background, align: typeof value === 'number' ? 'right' : undefined };
  })) };
}
export const mappingOf = (sheet: EditableSheet, fields: readonly Field[]): Mapping => {
  const headers = mappingHeadersOf(sheet);
  return Object.fromEntries(fields.map(field => {
    const column = sheet.columnBindings?.findIndex(binding => binding.fieldId === field.key) ?? -1;
    return [field.key, column < 0 ? null : headers[column]];
  }));
};
export function withMapping(sheet: EditableSheet, patch: Readonly<Record<string, string | null>>): EditableSheet {
  const headers = mappingHeadersOf(sheet);
  return Object.entries(patch).reduce((current, [fieldId, header]) => {
    const cleared = current.columnBindings?.flatMap((binding, column) => binding.fieldId === fieldId ? [column] : [])
      .reduce((next, column) => setSpreadsheetColumnField(next, column, null), current) ?? current;
    return header === null ? cleared : setSpreadsheetColumnField(cleared, headers.indexOf(header), fieldId);
  }, sheet);
}
export const withSheetMapping = (document: EditableWorkbook, sheetId: string, patch: Readonly<Record<string, string | null>>): EditableWorkbook =>
  ({ ...document, sheets: document.sheets.map(sheet => sheet.id === sheetId ? withMapping(sheet, patch) : sheet) });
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

type Range = { r0: number; c0: number; r1: number; c1: number };
export type CellPick = Readonly<{
  inside: (row: number, column: number) => boolean; edge: (row: number, column: number) => string | undefined;
  down: (row: number, column: number, extend: boolean) => void; enter: (row: number, column: number) => void;
}>;

function edgeShadow(box: Range, row: number, column: number): string | undefined {
  const parts = [row === box.r0 && 'inset 0 1px 0 0', row === box.r1 && 'inset 0 -1px 0 0', column === box.c0 && 'inset 1px 0 0 0', column === box.c1 && 'inset -1px 0 0 0'];
  return parts.filter(Boolean).map(part => `${part} var(--ui-muted)`).join(', ') || undefined;
}

export function useCellSelection() {
  const [selection, setSelection] = useState<Range>();
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    const up = () => setDragging(false);
    window.addEventListener('mouseup', up);
    return () => window.removeEventListener('mouseup', up);
  }, []);
  const box = selection && { r0: Math.min(selection.r0, selection.r1), r1: Math.max(selection.r0, selection.r1), c0: Math.min(selection.c0, selection.c1), c1: Math.max(selection.c0, selection.c1) };
  const inside = (row: number, column: number) => !!box && row >= box.r0 && row <= box.r1 && column >= box.c0 && column <= box.c1;
  const edge = (row: number, column: number) => !box || !inside(row, column) ? undefined : edgeShadow(box, row, column);
  const pick: CellPick = { inside, edge,
    down: (r, c, extend) => {
      setDragging(true);
      setSelection(extend && selection ? { ...selection, r1: r, c1: c } : { r0: r, c0: c, r1: r, c1: c });
    },
    enter: (r, c) => { if (dragging) setSelection(current => current && { ...current, r1: r, c1: c }); } };
  return { box, pick, clear: () => setSelection(undefined) };
}

export function useGridScroll(windowed: boolean, marked: number, columnWidth: number, { rowCount, columnCount }: { rowCount: number; columnCount: number }) {
  const [scroll, setScroll] = useState({ top: 0, left: 0 });
  const [viewportWidth, setViewportWidth] = useState(1024);
  const wrap = useRef<HTMLDivElement>(null), heads = useRef<(HTMLTableCellElement | null)[]>([]);
  useLayoutEffect(() => {
    const box = wrap.current;
    if (!windowed || !box) return;
    const measure = () => { if (box.clientWidth > 0) setViewportWidth(box.clientWidth); };
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(box);
    return () => observer.disconnect();
  }, [windowed]);
  useLayoutEffect(() => {
    const box = wrap.current;
    if (!box || marked < 0) return;
    if (windowed) {
      box.scrollLeft = Math.max(0, PREVIEW_GUTTER_WIDTH + marked * columnWidth - (box.clientWidth - columnWidth) / 2);
      setScroll(current => ({ ...current, left: box.scrollLeft }));
    } else {
      const head = heads.current[marked];
      if (head) box.scrollLeft = head.offsetLeft - (box.clientWidth - head.offsetWidth) / 2;
    }
  }, [columnWidth, marked, windowed]);
  return { wrap, heads,
    rows: windowed ? previewWindow(rowCount, scroll.top, 640, PREVIEW_ROW_HEIGHT) : { start: 0, end: rowCount, before: 0, after: 0 },
    columns: previewWindow(columnCount, windowed ? scroll.left : 0, windowed ? viewportWidth : columnCount * columnWidth, columnWidth),
    onScroll: ({ currentTarget }: UIEvent<HTMLElement>) => setScroll({ top: currentTarget.scrollTop, left: currentTarget.scrollLeft }),
    toTop: () => {
      if (wrap.current) wrap.current.scrollTop = 0;
      setScroll(current => ({ ...current, top: 0 }));
    } };
}
