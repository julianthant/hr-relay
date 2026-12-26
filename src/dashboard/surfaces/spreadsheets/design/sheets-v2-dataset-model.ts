import { useWorksheetCapture } from './sheets-v2-capture-model.js';
import { useEffect, useLayoutEffect, useRef, useState, type UIEvent } from 'react';
import { cellText } from '../../../../rules/spreadsheets/cell-text.js';
import type { EditableSheet, EditableWorkbook, SheetRow } from '../../../../rules/spreadsheets/workbook-io.js';
import { columnName, spreadsheetSaveMatches } from '../spreadsheet-editor-model.js';
import { spreadsheetHeaderRow } from '../../../../rules/spreadsheets/column-mapping.js';
import { setSpreadsheetColumnField } from '../spreadsheet-column-import-model.js';
import type { SpreadsheetDraft } from '../../../state/spreadsheet-draft.js';
import type { Field } from './sheets-v2-model.js';
export type Mapping = Readonly<Record<string, string | null>>;
export interface Cell { readonly text: string; readonly fill?: string; readonly align?: 'right' }
type PreviewAuthority = Pick<SpreadsheetDraft, 'opened' | 'intent'>;
type WorksheetLayout = Readonly<{ sheet: EditableSheet; authority?: PreviewAuthority }>;
type SheetCells = Pick<SheetRow, 'cells'>;
export interface Dataset { readonly headers: readonly string[]; readonly rows: readonly SheetCells[]; readonly layout?: WorksheetLayout }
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
export const datasetOf = (sheet: EditableSheet): Dataset => ({ headers: mappingHeadersOf(sheet), rows: sheet.rows.slice(spreadsheetHeaderRow(sheet)) });
export function cellAt({ cells }: SheetCells, column: number): Cell {
  const cell = cells[column];
  return { text: cell ? cellText(cell) : '', fill: cell?.background, align: typeof cell?.value === 'number' ? 'right' : undefined };
}
export const cellsOf = (row: SheetCells, start: number, end: number): readonly Cell[] => Array.from({ length: end - start }, (_, offset) => cellAt(row, start + offset));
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
    const { text } = cellAt(row, column);
    if (text && samples.push(text) === 2) break;
  }
  return samples.join(', ');
}
export const matchedCount = (fields: readonly Field[], mapping: Mapping): number => fields.filter(field => mapping[field.key]).length;
export const PREVIEW_ROW_HEIGHT = 28;
export const PREVIEW_GUTTER_WIDTH = 60;
const windowStep = (offset: number, size: number) => Math.floor(offset / size) * size;
export function previewWindow(length: number, offset: number, viewport: number, size: number) {
  const start = Math.min(length, Math.max(0, Math.floor(offset / size) - 2));
  const end = Math.min(length, start + Math.ceil(viewport / size) + 5);
  return { start, end, before: start * size, after: (length - end) * size };
}
type Range = { r0: number; c0: number; r1: number; c1: number };
type DisplayLayout = { dataset: Dataset; matches?: readonly number[] };
type Selection = { range: Range; layout: DisplayLayout; dragging: boolean };
function confirmsLayoutSave(intent: PreviewAuthority['intent'], current: PreviewAuthority['opened']): boolean {
  return !!current && !!intent && intent.libraryId === current.libraryId && intent.expectedVersion + 1 === current.version
    && spreadsheetSaveMatches({ ...intent.draft, libraryId: current.libraryId }, { state: 'confirmed', version: current.version, readback: current.workbook });
}
function sameWorkbookIdentity(before: PreviewAuthority['opened'], after: PreviewAuthority['opened']): boolean {
  return before?.libraryId === after?.libraryId && before?.createdAt === after?.createdAt;
}

function sameWorksheetSource(before: WorksheetLayout, after: WorksheetLayout): boolean {
  const previous = before.authority?.opened, current = after.authority?.opened;
  if (before.sheet.id !== after.sheet.id || !sameWorkbookIdentity(previous, current)
    || spreadsheetHeaderRow(before.sheet) !== spreadsheetHeaderRow(after.sheet)) return false;
  return before.sheet.rows === after.sheet.rows || (!!current && previous?.version === current.version)
    || confirmsLayoutSave(before.authority?.intent, current);
}

function sameColumn(before: Dataset, after: Dataset, column: number): boolean {
  const previous = before.layout?.sheet.columnBindings?.[column], current = after.layout?.sheet.columnBindings?.[column];
  return after.headers[column] !== undefined && after.headers[column] === before.headers[column]
    && (!previous || !current || (previous.id === current.id && previous.sourceColumn === current.sourceColumn && previous.sourceHeader === current.sourceHeader));
}

const sourceRowAt = ({ layout }: Dataset, row: number) => layout?.sheet.rows[row + (layout.sheet.headerRow ?? 1)];
const sameCell = (a: Cell, b: Cell) => a.text === b.text && a.fill === b.fill && a.align === b.align;
const displayRowIndex = ({ matches }: DisplayLayout, row: number) => matches ? matches[row] : row;

function sameDisplayRow(before: DisplayLayout, after: DisplayLayout, row: number, box: Range): boolean {
  const from = displayRowIndex(before, row), to = displayRowIndex(after, row);
  if (from === undefined || to === undefined || from !== to) return false;
  const previous = before.dataset.rows[from], current = after.dataset.rows[to];
  if (!previous || !current) return false;
  const oldRow = sourceRowAt(before.dataset, from), newRow = sourceRowAt(after.dataset, to);
  if (oldRow?.id !== newRow?.id || oldRow?.sourceRow !== newRow?.sourceRow) return false;
  for (let column = box.c0; column <= box.c1; column++) {
    if (!sameCell(cellAt(previous, column), cellAt(current, column))) return false;
  }
  return true;
}

function sameSelectedCells(before: DisplayLayout, after: DisplayLayout, box: Range): boolean {
  const source = before.dataset.layout, target = after.dataset.layout;
  if (source && target && !sameWorksheetSource(source, target)) return false;
  if (!!source !== !!target) return false;
  for (let column = box.c0; column <= box.c1; column++) if (!sameColumn(before.dataset, after.dataset, column)) return false;
  if (source?.sheet === target?.sheet && before.dataset.rows === after.dataset.rows && before.matches === after.matches) return true;
  for (let row = box.r0; row <= box.r1; row++) if (!sameDisplayRow(before, after, row, box)) return false;
  return true;
}
export type CellPick = Readonly<{
  inside: (row: number, column: number) => boolean; edge: (row: number, column: number) => string | undefined;
  down: (row: number, column: number, extend: boolean, dragging?: boolean) => void; enter: (row: number, column: number) => void;
}>;

function edgeShadow(box: Range, row: number, column: number): string | undefined {
  const parts = [row === box.r0 && 'inset 0 1px 0 0', row === box.r1 && 'inset 0 -1px 0 0', column === box.c0 && 'inset 1px 0 0 0', column === box.c1 && 'inset -1px 0 0 0'];
  return parts.filter(Boolean).map(part => `${part} var(--ui-muted)`).join(', ') || undefined;
}

export function useCellSelection(layout: DisplayLayout) {
  const [stored, setSelection] = useState<Selection>();
  useEffect(() => {
    const up = () => setSelection(current => current?.dragging ? { ...current, dragging: false } : current);
    window.addEventListener('mouseup', up);
    return () => window.removeEventListener('mouseup', up);
  }, []);
  const range = stored?.range;
  let box = range && { r0: Math.min(range.r0, range.r1), r1: Math.max(range.r0, range.r1), c0: Math.min(range.c0, range.c1), c1: Math.max(range.c0, range.c1) };
  if (stored && box && (stored.layout.dataset !== layout.dataset || stored.layout.matches !== layout.matches)) {
    const next = sameSelectedCells(stored.layout, layout, box) ? { ...stored, layout } : undefined;
    setSelection(next);
    if (!next) box = undefined;
  }
  useWorksheetCapture(layout.dataset, layout.matches, box?.r0, box?.r1);
  const inside = (row: number, column: number) => !!box && row >= box.r0 && row <= box.r1 && column >= box.c0 && column <= box.c1;
  const edge = (row: number, column: number) => !box || !inside(row, column) ? undefined : edgeShadow(box, row, column);
  const pick: CellPick = { inside, edge,
    down: (r, c, extend, dragging = true) => setSelection({
      layout, dragging, range: extend && box && range ? { ...range, r1: r, c1: c } : { r0: r, c0: c, r1: r, c1: c },
    }),
    enter: (r, c) => setSelection(current => current?.dragging ? { ...current, range: { ...current.range, r1: r, c1: c } } : current) };
  return { box, pick, range, clear: () => setSelection(undefined) };
}

export function useGridScroll(windowed: boolean, columnWidth: number, { rowCount, columnCount }: { rowCount: number; columnCount: number }) {
  const [top, setTop] = useState(0), [left, setLeft] = useState(0);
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
  const toColumn = (column: number) => {
    const box = wrap.current;
    if (!box || column < 0) return;
    if (windowed) {
      box.scrollLeft = Math.max(0, PREVIEW_GUTTER_WIDTH + column * columnWidth - (box.clientWidth - columnWidth) / 2);
      setLeft(windowStep(box.scrollLeft, columnWidth));
    } else {
      const head = heads.current[column];
      if (head) box.scrollLeft = head.offsetLeft - (box.clientWidth - head.offsetWidth) / 2;
    }
  };
  const rowsAt = (y: number) => previewWindow(rowCount, y, 640, PREVIEW_ROW_HEIGHT);
  const columnsAt = (x: number) => previewWindow(columnCount, x, windowed ? viewportWidth : columnCount * columnWidth, columnWidth);
  return { wrap, heads, toColumn,
    rows: windowed ? rowsAt(top) : { start: 0, end: rowCount, before: 0, after: 0 },
    columns: columnsAt(windowed ? left : 0),
    onScroll: ({ currentTarget }: Pick<UIEvent<HTMLElement>, "currentTarget">) => {
      const active = currentTarget.ownerDocument.activeElement;
      if (active instanceof HTMLTableCellElement && active.dataset.cell && currentTarget.contains(active)) {
        const [r, c] = active.dataset.cell.split(':').map(Number);
        const rows = rowsAt(currentTarget.scrollTop), columns = columnsAt(currentTarget.scrollLeft);
        if (r < rows.start || r >= rows.end || c < columns.start || c >= columns.end) currentTarget.focus({ preventScroll: true });
      }
      setTop(windowStep(currentTarget.scrollTop, PREVIEW_ROW_HEIGHT));
      setLeft(windowStep(currentTarget.scrollLeft, columnWidth));
    },
    toTop: () => {
      if (wrap.current) wrap.current.scrollTop = 0;
      setTop(0);
    } };
}
