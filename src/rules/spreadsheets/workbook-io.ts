import { readXlsx, writeXlsx, Workbook, type Cell } from '@shbernal/ts-xlsx';
import { parse } from 'csv-parse/browser/esm/sync';
import type { EditableWorkbook as LibraryWorkbook } from '../../models/dashboard/workbooks.js';
import { assertSpreadsheetWithinInflateLimit, SpreadsheetInflateLimitError } from './spreadsheet-inflate-limit.js';
import { cellText } from './cell-text.js';
export { cellText };
import { defaultCellFont, fillBackground, fromLibraryFill, toLibraryFill } from './workbook-color.js';
import { MAX_WORKBOOK_FILE_BYTES, MAX_WORKBOOK_FILE_MEGABYTES, MAX_WORKBOOK_GRID_CELLS, MAX_WORKBOOK_POPULATED_CELLS, populatedSpreadsheetValue, workbookSizeIssue } from './workbook-size.js';
import { hasUnsupportedMetadata } from './workbook-metadata.js';
import { spreadsheetValueInput } from './workbook-input.js';
export { spreadsheetColor } from './workbook-color.js';
export type SheetCell = Readonly<{ value: string | number | boolean | Date | null; fill?: LibraryWorkbook['sheets'][number]['rows'][number]['cells'][number]['fill']; background?: string; numFmt?: string; richText?: LibraryWorkbook['sheets'][number]['rows'][number]['cells'][number]['richText']; hyperlink?: string; tooltip?: string }>;
export type SheetRow = Readonly<{ id: string; sourceRow?: number; cells: readonly SheetCell[] }>;
export type EditableSheet = Readonly<{ id: string; name: string; rows: readonly SheetRow[]; width: number; hidden: readonly number[]; headerRow?: number; sourceHeaderRow?: number; columnBindings?: ReadonlyArray<NonNullable<LibraryWorkbook['sheets'][number]['columnBindings']>[number]> }>;
export type EditableWorkbook = Readonly<{ name: string; libraryId?: string; sheets: readonly EditableSheet[]; themes: LibraryWorkbook['themes']; hasFormulas: boolean; unsupportedMetadata?: boolean }>;

function unsupportedStyle(cell: Cell) {
  return !defaultCellFont(cell.style.font) || (cell.style.border && Object.keys(cell.style.border).length > 0)
        || (cell.style.alignment && Object.keys(cell.style.alignment).length > 0)
        || (cell.style.protection && Object.keys(cell.style.protection).length > 0)
        || (cell.fill?.type === 'gradient' && cell.fill.gradient === 'path' && (cell.fill.right !== undefined || cell.fill.bottom !== undefined));
}

type ImportFlags = { hasFormulas: boolean; unsupportedCellMetadata: boolean };

function displayedValue(value: Cell['value'], flags: ImportFlags) {
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    if ('formula' in value || 'sharedFormula' in value || 'shareType' in value) { flags.hasFormulas = true; value = value.result ?? null; }
  }
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    if ('richText' in value) value = value.richText.map(part => part.text).join('');
    else if ('error' in value) { flags.unsupportedCellMetadata = true; value = value.error; }
  }
  return value;
}

function readCell(sheet: Workbook['worksheets'][number], cell: Cell, themes: EditableWorkbook['themes'], flags: ImportFlags): SheetCell {
  if (unsupportedStyle(cell)) flags.unsupportedCellMetadata = true;
  const value = cell.value;
  const richText = value && typeof value === 'object' && 'richText' in value ? value.richText.map(part => structuredClone(part)) : undefined;
  const link = sheet.hyperlinkAt(cell.address);
  const displayed = displayedValue(value, flags);
  const fill = fromLibraryFill(cell.fill);
  return { value: displayed, fill, background: fillBackground(fill, themes), numFmt: cell.numFmt, ...(richText === undefined ? {} : { richText }), ...(link === undefined ? {} : { hyperlink: link.target, ...(link.tooltip === undefined ? {} : { tooltip: link.tooltip }) }) };
}

function sheetSizes(workbook: Workbook, input: Awaited<ReturnType<typeof spreadsheetValueInput>>) {
  let populatedCells = 0;
  const extents = workbook.worksheets.map(sheet => {
    const dimension = input.dimensions.get(sheet.name);
    let width = Math.max(1, dimension?.width ?? 0), valueWidth = 1, valueHeight = 1;
    const height = Math.max(1, sheet.rowCount, dimension?.height ?? 0);
    for (const row of sheet.rows()) for (const cell of row.cells) {
      width = Math.max(width, cell.col);
      const value = cell.value;
      const populated = value !== null && typeof value === 'object' && 'richText' in value
        ? value.richText.some(run => run.text !== '') : populatedSpreadsheetValue(value);
      if (!populated) continue;
      populatedCells++;
      valueWidth = Math.max(valueWidth, cell.col);
      valueHeight = Math.max(valueHeight, cell.row);
    }
    return { width, height, valueWidth, valueHeight };
  });
  const trimPadding = extents.reduce((count, size) => count + size.width * size.height, 0) > MAX_WORKBOOK_GRID_CELLS;
  const sizes = extents.map(size => trimPadding ? { width: size.valueWidth, height: size.valueHeight } : size);
  const issue = workbookSizeIssue(populatedCells, sizes.reduce((count, size) => count + size.width * size.height, 0));
  if (issue) throw new Error(`SPREADSHEET_SIZE_UNSUPPORTED: ${issue}`);
  return { sizes, extents };
}

export async function importWorkbook(name: string, data: ArrayBuffer): Promise<EditableWorkbook> {
  if (data.byteLength > MAX_WORKBOOK_FILE_BYTES) throw new Error(`SPREADSHEET_TOO_LARGE: maximum file size is ${MAX_WORKBOOK_FILE_MEGABYTES} MB.`);
  if (/\.csv$/i.test(name)) {
    const values: string[][] = parse(new TextDecoder().decode(data), { bom: true, relax_column_count: true, skip_empty_lines: false });
    const width = values.reduce((max, row) => Math.max(max, row.length), 1);
    if (!values.length) throw new Error(`SPREADSHEET_SIZE_UNSUPPORTED: This file has 0 populated cells (limit ${MAX_WORKBOOK_POPULATED_CELLS.toLocaleString('en-US')}). Choose a nonempty CSV file and try again.`);
    const populatedCells = values.reduce((count, row) => count + row.filter(populatedSpreadsheetValue).length, 0);
    const issue = workbookSizeIssue(populatedCells, values.length * width);
    if (issue) throw new Error(`SPREADSHEET_SIZE_UNSUPPORTED: ${issue}`);
    return { name, themes: [], hasFormulas: false, sheets: [{ id: 'csv', name: 'Sheet 1', width, hidden: [], rows: values.map((row, index) => ({ id: `row-${index}`, sourceRow: index + 1, cells: Array.from({ length: width }, (_, column) => ({ value: row[column] ?? '' })) })) }] };
  }
  if (!/\.xlsx$/i.test(name)) throw new Error('SPREADSHEET_FORMAT_UNSUPPORTED: choose XLSX or CSV.');
  try {
    await assertSpreadsheetWithinInflateLimit(data);
  } catch (cause) {
    if (cause instanceof SpreadsheetInflateLimitError) throw new Error(`SPREADSHEET_TOO_LARGE: maximum file size is ${MAX_WORKBOOK_FILE_MEGABYTES} MB.`, { cause });
    throw cause;
  }
  const input = await spreadsheetValueInput(data);
  const workbook = readXlsx(new Uint8Array(input.data));
  const themes: EditableWorkbook['themes'] = workbook.themePart?.parts.reduce<Record<string, string>>((parts, part) => {
    if (part.path.endsWith('.xml') && part.path.includes('/theme/')) parts[part.path.split('/').at(-1)!.replace('.xml', '')] = new TextDecoder().decode(part.bytes);
    return parts;
  }, {}) ?? {};
  const { sizes, extents } = sheetSizes(workbook, input);
  const flags = { hasFormulas: false, unsupportedCellMetadata: sizes.some((size, index) => size.width !== extents[index].width || size.height !== extents[index].height || workbook.worksheets[index].columnCount > size.width) };
  const sheets = workbook.worksheets.map((sheet, index) => {
    const { width, height } = sizes[index];
    const rows = Array.from({ length: height }, (_, rowIndex) => ({
      id: `${sheet.id}-${rowIndex}`, sourceRow: rowIndex + 1,
      cells: Array.from({ length: width }, (_, columnIndex) => readCell(sheet, sheet.getRow(rowIndex + 1).getCell(columnIndex + 1), themes, flags)),
    }));
    return { id: String(sheet.id), name: sheet.name, rows, width, hidden: Array.from({ length: width }, (_, column) => column).filter(column => sheet.getColumn(column + 1).hidden) };
  });
  if (!sheets.length) throw new Error('SPREADSHEET_HAS_NO_SHEETS');
  return { name, sheets, themes, hasFormulas: flags.hasFormulas, ...(flags.unsupportedCellMetadata || await hasUnsupportedMetadata(data) ? { unsupportedMetadata: true } : {}) };
}
export function writeWorkbookCsv(sheet: EditableSheet): string {
  return sheet.rows.map(row => row.cells.filter((_, index) => !sheet.hidden.includes(index)).map(cell => {
    const text = cellText(cell);
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  }).join(',')).join('\r\n');
}
export async function writeWorkbookXlsx(document: EditableWorkbook, options: Readonly<{ columns: 'visible' | 'all'; createdAt?: string; modifiedAt?: string }> = { columns: 'visible' }): Promise<ArrayBuffer> {
  const workbook = new Workbook();
  for (const sheet of document.sheets) {
    const target = workbook.addWorksheet(sheet.name);
    sheet.rows.forEach((row, index) => {
      let column = 1;
      row.cells.forEach((cell, source) => {
        if (options.columns === 'visible' && sheet.hidden.includes(source)) return;
        const next = target.getRow(index + 1).getCell(column++);
        next.value = cell.richText ? { richText: structuredClone(cell.richText) } : cell.value;
        if (cell.hyperlink !== undefined) target.addHyperlink({ ref: next.address, target: cell.hyperlink, ...(cell.tooltip === undefined ? {} : { tooltip: cell.tooltip }) });
        if (cell.numFmt !== undefined) next.numFmt = cell.numFmt;
        if (cell.fill) next.fill = toLibraryFill(cell.fill);
      });
    });
    if (options.columns === 'all') for (const column of sheet.hidden) target.getColumn(column + 1).hidden = true;
  }
  if (options.createdAt) workbook.properties.created = new Date(options.createdAt);
  if (options.modifiedAt) workbook.properties.modified = new Date(options.modifiedAt);
  const themeXml = Object.values(document.themes).find(value => typeof value === 'string' && value.includes('clrScheme'));
  const { default: JSZip } = await import('jszip');
  const archive = await JSZip.loadAsync(writeXlsx(workbook));
  for (const [index, sheet] of document.sheets.entries()) {
    const width = options.columns === 'all' ? sheet.width : Array.from({ length: sheet.width }, (_, column) => column).filter(column => !sheet.hidden.includes(column)).length;
    const path = `xl/worksheets/sheet${index + 1}.xml`;
    const entry = archive.file(path);
    if (!entry) throw new Error('SPREADSHEET_WORKSHEET_REFERENCE_INVALID');
    const end = workbook.worksheets[index].getRow(Math.max(1, sheet.rows.length)).getCell(Math.max(1, width)).address;
    const xml = await entry.async('string');
    if (!/<dimension ref="[^"]*"\/>/u.test(xml)) throw new Error('SPREADSHEET_DIMENSIONS_INVALID');
    archive.file(path, xml.replace(/<dimension ref="[^"]*"\/>/u, `<dimension ref="A1:${end}"/>`));
  }
  if (themeXml) archive.file('xl/theme/theme1.xml', themeXml);
  if (options.modifiedAt) for (const entry of Object.values(archive.files)) entry.date = new Date(options.modifiedAt);
  return archive.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' });
}
